import { API_BASE } from './config.js'
import { getToken, getAuthHeaders, handle401 } from './auth.js'
import { buildSettingsContext } from './settings.js'
import { loadReminders } from './reminders.js'
// NOTE: circular import — modal.js imports resetConversation/continueSideAction/
// lastResultIntent from this file, and this file imports showConfirmModal from
// modal.js. This is safe in ES modules as long as neither side uses the other's
// binding at the top level of the module (only inside function bodies, which
// is the case here — everything below is called later, at event time, well
// after both modules have finished loading).
import { showConfirmModal } from './modal.js'
import { micBtn, typeBtn, typeArea, typeInput, typeSend, chatBubbles, chatCloseBtn, micToast } from './dom.js'

// ─── State ────────────────────────────────────────────────────────────────────
let mediaRecorder = null
let audioChunks   = []
let recording     = false
export let agentMessages = []
export let awaitingReply = false
export let awaitingCloseConfirmation = false   // true right after an 'answer' — watching for thanks/no

// The whole-conversation intent the server classified from the FIRST message
// (e.g. "move my meeting to 5pm" stays "update" for the whole conversation).
// Tracked so the modal/update/delete handlers can tell "the thing this
// conversation was actually about just finished" apart from "a detour
// happened along the way (e.g. creating a replacement while updating)".
export let lastResultIntent = null

// ─── Toast ────────────────────────────────────────────────────────────────────
let toastTimer = null
export function showToast(msg) {
  micToast.textContent = msg
  micToast.classList.add('show')
  clearTimeout(toastTimer)
  if (msg) toastTimer = setTimeout(() => micToast.classList.remove('show'), 3000)
}

// ─── Mic State ────────────────────────────────────────────────────────────────
export function setMicState(state) {
  micBtn.classList.remove('recording', 'processing')
  switch (state) {
    case 'recording':  micBtn.classList.add('recording');  break
    case 'processing':
    case 'thinking':   micBtn.classList.add('processing'); break
  }
}

// ─── Chat Bubbles ─────────────────────────────────────────────────────────────
export function addBubble(text, role) {
  const wrap   = document.createElement('div')
  wrap.className = `bubble-wrap ${role}`
  const bubble = document.createElement('div')
  bubble.className   = `bubble bubble-${role}`
  bubble.textContent = text
  wrap.appendChild(bubble)
  chatBubbles.appendChild(wrap)
  chatBubbles.scrollTop = chatBubbles.scrollHeight
  updateChatPanelVisibility()
}

export function clearBubbles() {
  chatBubbles.innerHTML = ''
  updateChatPanelVisibility()
}

// Opaque backdrop + close button + type button all track "is there an actual
// conversation on screen right now" — same condition, one helper, called
// after every bubble add/clear so they can never drift out of sync.
// (typeBtn used to only show when awaitingReply was true — right after the
// agent asked a clarifying question — which meant it vanished the rest of
// the time, including during any normal ongoing conversation. Now it's
// available any time there's something to reply to, not just that one
// specific moment.)
function updateChatPanelVisibility() {
  const hasContent = chatBubbles.children.length > 0
  chatBubbles.classList.toggle('active', hasContent)
  chatCloseBtn.style.display = hasContent ? 'flex' : 'none'
  typeBtn.style.display      = hasContent ? 'flex' : 'none'
  _repositionFloatingButtons()
}

// The close/type buttons used to sit at hardcoded positions that assumed the
// panel was already at its max height — so with just 1-2 bubbles they looked
// stranded way above the actual content. This reads the panel's REAL current
// top edge (which changes as bubbles are added, up to max-height, and again
// whenever the type box opens/closes and shifts the panel) and places both
// buttons right above it, every time. No transition mismatch: bottom-based
// CSS changes (bubble growth) are instant, so an immediate read is correct;
// the type-open shift below calls this again after its own transition ends.
function _repositionFloatingButtons() {
  if (chatBubbles.children.length === 0) return
  const rect = chatBubbles.getBoundingClientRect()
  const gap  = 10
  const bottom = (window.innerHeight - rect.top + gap) + 'px'
  chatCloseBtn.style.bottom = bottom
  typeBtn.style.bottom      = bottom
}

chatCloseBtn.addEventListener('click', () => resetConversation())

// ─── Recording ────────────────────────────────────────────────────────────────
micBtn.addEventListener('click', async () => {
  if (!recording) await startRecording()
  else stopRecording()
})

async function startRecording() {
  try {
    const stream    = await navigator.mediaDevices.getUserMedia({ audio: true })
    mediaRecorder   = new MediaRecorder(stream)
    audioChunks     = []
    mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunks.push(e.data) }
    mediaRecorder.onstop = async () => {
      const audioBlob = new Blob(audioChunks, { type: 'audio/webm' })
      await handleAudioInput(audioBlob)
      stream.getTracks().forEach(t => t.stop())
    }
    mediaRecorder.start()
    recording = true
    setMicState('recording')
  } catch (err) {
    alert('Microphone access denied.')
    console.error(err)
  }
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop()
  recording = false
  setMicState('processing')
}

// ─── Type Button ──────────────────────────────────────────────────────────────
// Opening the type box used to just overlay it directly on top of the chat
// panel (both had the same fixed position) — hiding whatever reply you were
// trying to read. Now the panel shifts itself up out of the way in sync.
function _setTypeAreaOpen(open) {
  typeArea.classList.toggle('show', open)
  typeBtn.classList.toggle('open', open)
  chatBubbles.classList.toggle('type-open', open)
  if (open) typeInput.focus()
  _repositionFloatingButtons()                    // instant part of the shift
  setTimeout(_repositionFloatingButtons, 210)      // settle after the 0.2s transition
}

typeBtn.addEventListener('click', () => {
  _setTypeAreaOpen(!typeArea.classList.contains('show'))
})

typeSend.addEventListener('click', () => sendTypedReply())
typeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTypedReply() })

function sendTypedReply() {
  const text = typeInput.value.trim()
  if (!text) return
  typeInput.value = ''
  _setTypeAreaOpen(false)
  handleTextInput(text)
}

// ─── Input Handlers ───────────────────────────────────────────────────────────
async function handleAudioInput(audioBlob) {
  if (audioBlob.size < 1000) {
    setMicState('idle')
    alert('Recording too short — please speak for at least 2 seconds.')
    return
  }
  setMicState('processing')
  try {
    const formData = new FormData()
    formData.append('audio', audioBlob, 'recording.webm')
    const res = await fetch(`${API_BASE}/transcribe`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${getToken()}` },
      body: formData
    })
    if (res.status === 401) { handle401(); return }
    const data       = await res.json()
    const transcript = data.transcript?.trim()
    if (!transcript) {
      setMicState('idle')
      alert('Could not hear anything. Try speaking louder.')
      return
    }
    await handleTextInput(transcript)
  } catch (err) {
    console.error(err)
    setMicState('idle')
    alert('Something went wrong during transcription.')
  }
}

// Purely local sign-off detection. Comparing a string against a short word
// list costs microseconds and doesn't need a round-trip to the LLM just to
// notice someone said "thanks."
//
// REWORKED: "thanks" and "no" used to be handled differently — "no" closed
// the chat, but "thanks" replied "Anything else you'd like to know?" and
// STAYED in awaitingCloseConfirmation. So "thanks" → "anything else?" →
// "no" → close was the only way out, and "thanks, that's all" hit the
// thanks branch first and re-opened the question it was already answering.
// That's the loop users kept hitting. Both are now the same thing: a
// sign-off. Neither one asks a follow-up question. The chat closes.
const _SIGNOFF_WORDS = [
  // gratitude
  'thank you', 'thanks', 'thankyou', 'thnx', 'tq', 'thx', 'ty', 'cheers',
  // declines
  'no', 'nope', 'nah', 'no thanks', 'no thank you', "that's all", 'thats all',
  "that's it", 'thats it', "i'm good", 'im good', 'nothing else', 'nothing',
  'all good', "that's everything", 'thats everything', 'done', "that's fine",
  // goodbyes
  'bye', 'goodbye', 'see ya', 'see you', 'later', 'ok bye', 'okay bye',
  // bare acknowledgements, only meaningful in the closing window
  'ok', 'okay', 'k', 'kk', 'cool', 'great', 'perfect', 'nice', 'got it', 'sure'
]

// Longest-first so "no thanks" is consumed before "no", and a multi-word
// sign-off can't be shadowed by a shorter one that happens to prefix it.
const _SIGNOFF_SORTED = [..._SIGNOFF_WORDS].sort((a, b) => b.length - a.length)

// Words that can sit between or after sign-offs without adding meaning, so
// "ok thanks then" is still just a sign-off.
const _FILLER = ['and', 'then', 'ok', 'okay', 'so', 'well', 'man', 'mate',
                 'bro', 'yaar', 'ra', 'da', 'na', 'please', 'pls']

// A message is a sign-off only if the WHOLE thing is sign-offs and filler.
//
// This used to be a prefix test — if the message STARTED with a sign-off
// word, it closed the chat. That's wrong in the most common case there is:
// "no, change it to 6pm" right after an update is a correction, not a
// goodbye, and it was being swallowed as one. Same for "ok now add lunch",
// "thanks, can you also delete the gym one", "nothing at 5pm right?" —
// eight of sixteen test phrases came out backwards, all of them closing a
// conversation the user was still in the middle of.
//
// So: consume sign-off phrases and filler from the front, and only call it
// a sign-off if there's nothing substantive left over.
function _isSignoff(t) {
  let rest = t
    .toLowerCase()
    .replace(/[^a-z' ]+/g, ' ')   // punctuation out, apostrophes kept for "that's"
    .replace(/\s+/g, ' ')
    .trim()

  if (!rest) return false

  let consumedSignoff = false
  let moved = true
  while (rest && moved) {
    moved = false

    for (const w of _SIGNOFF_SORTED) {
      if (rest === w || rest.startsWith(w + ' ')) {
        rest = rest.slice(w.length).trim()
        consumedSignoff = true
        moved = true
        break
      }
    }
    if (moved) continue

    for (const f of _FILLER) {
      if (rest === f || rest.startsWith(f + ' ')) {
        rest = rest.slice(f.length).trim()
        moved = true
        break
      }
    }
  }

  // Nothing substantive left, and at least one actual sign-off in there —
  // bare filler like "so" on its own shouldn't close anything.
  return rest === '' && consumedSignoff
}

// Rotated so a user who closes several conversations in a row doesn't get
// the identical sign-off every time — the same reason the agent prompt
// forbids reusing a closer verbatim.
const _CLOSING_LINES = [
  'Anytime 👋',
  'All set — catch you later.',
  'Cool, see ya 👋',
  'Got it. Later!',
  'Nice one 👋'
]
let _closingIdx = Math.floor(Math.random() * _CLOSING_LINES.length)
function _nextClosingLine() {
  const line = _CLOSING_LINES[_closingIdx % _CLOSING_LINES.length]
  _closingIdx++
  return line
}

// Shared by the local sign-off path and the agent's own end_conversation
// action: say one last thing, then collapse the panel. Same end state as
// the user tapping ✕ — that's the whole point, the agent closes the chat
// so the user doesn't have to.
// True while the create-confirm modal is on screen. Closing the conversation
// underneath it would wipe agentMessages while a save is still pending, so
// both close paths check this first.
function _modalIsOpen() {
  const o = document.getElementById('overlay')
  return !!o && o.classList.contains('show')
}

function closeConversation(text) {
  if (_modalIsOpen()) return
  awaitingCloseConfirmation = false
  awaitingReply = false
  if (text) addBubble(text, 'agent')
  setMicState('idle')
  setTimeout(resetConversation, text ? 1300 : 0)
}

export async function handleTextInput(text) {
  _cancelIdleClose()   // user is still here — don't auto-close under them

  // If we just answered a question and are watching for "thanks"/"no", handle
  // it locally — no need to burn a backend call on a closing pleasantry.
  // Anything that ISN'T a clear thanks/close signal falls through and is
  // treated as a genuine follow-up question, sent to the backend as normal.
  if (awaitingCloseConfirmation) {
    if (_isSignoff(text)) {
      // One bubble, one sign-off, closed. No "anything else?" — the whole
      // point is that this is the LAST turn, so asking another question
      // here would defeat it.
      addBubble(text, 'user')
      closeConversation(_nextClosingLine())
      return
    }
    // real follow-up question — stop watching for a close signal, proceed normally
    awaitingCloseConfirmation = false
  }

  // Abandon-the-whole-conversation words. These used to be matched with
  // .includes(), which meant "cancel my 5pm dentist" and "stop reminding me
  // about the gym" wiped the conversation instead of being sent to the agent
  // as the delete requests they obviously are. Matched as a whole utterance
  // now — "cancel" alone abandons, "cancel my 5pm" goes to the agent.
  const cancelWords = ['cancel', 'never mind', 'nevermind', 'forget it', 'abort', 'start over']
  const _bare = text.toLowerCase().trim().replace(/[.!,]+$/, '')
  if (cancelWords.includes(_bare) && agentMessages.length > 0) {
    resetConversation()
    setMicState('idle')
    return
  }

  addBubble(text, 'user')
  const msgContent = agentMessages.length === 0
    ? buildSettingsContext() + '\n' + text
    : text
  agentMessages.push({ role: 'user', content: msgContent })
  setMicState('thinking')
  awaitingReply = false

  await _sendToAgent()
}

// Fires the actual /agent request and hands the response to processAgentResult.
// Shared by handleTextInput AND continueSideAction below — the "resume the
// original task after a detour" flow needs the exact same response handling,
// just without a fresh user bubble/message being typed first.
async function _sendToAgent() {
  try {
    const res = await fetch(`${API_BASE}/agent`, {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ messages: agentMessages })
    })
    if (res.status === 401) { handle401(); return }
    const result = await res.json()

    if (result.messages) {
      agentMessages = result.messages.filter(m => m.role !== 'system')
    }
    processAgentResult(result)
  } catch (err) {
    console.error(err)
    awaitingReply = false
    setMicState('idle')
    alert('Something went wrong — check the console.')
  }
}

// If a finished conversation is left sitting open and the user never comes
// back to it, close it ourselves rather than leaving a dead panel on screen.
// Cleared by any new input, so it can never fire mid-sentence.
let _idleCloseTimer = null
const IDLE_CLOSE_MS = 20000

function _armIdleClose() {
  clearTimeout(_idleCloseTimer)
  _idleCloseTimer = setTimeout(() => {
    if (awaitingCloseConfirmation && !_modalIsOpen()) resetConversation()
  }, IDLE_CLOSE_MS)
}
export function _cancelIdleClose() { clearTimeout(_idleCloseTimer) }

export function processAgentResult(result) {
  lastResultIntent = result.intent || lastResultIntent

  if (result.type === 'closing') {
    // The agent ended it. Collapse the panel — same end state as tapping ✕,
    // just without making the user do it.
    _cancelIdleClose()
    closeConversation(result.text)
    return
  }

  if (result.type === 'question') {
    awaitingReply = true
    addBubble(result.text, 'agent')
    setMicState('idle')
  } else if (result.type === 'reminder') {
    awaitingReply = false
    setMicState('idle')
    showConfirmModal(result.data)
  } else if (result.type === 'answer') {
    awaitingReply = false
    addBubble(result.text, 'agent')
    setMicState('idle')
    // Don't auto-reset — user might want to ask a follow-up. But now we
    // watch for a thanks/no so the chat has an actual way to close instead
    // of just sitting open forever with no resolution.
    awaitingCloseConfirmation = true
    _armIdleClose()

  } else if (result.type === 'updated' || result.type === 'deleted') {
    // Both behave identically — the only difference was which intent label
    // counted as "this was the point of the conversation", so that's the
    // only thing that varies now.
    const wasThePoint = lastResultIntent === (result.type === 'updated' ? 'update' : 'delete')
    awaitingReply = false
    addBubble(result.text, 'agent')
    setMicState('idle')
    loadReminders()

    if (wasThePoint) {
      // CHANGED: used to hard-reset after 1.8s, which cut off anyone about
      // to say "actually make it 7 instead". Now the conversation stays
      // open for a follow-up; a sign-off closes it instantly, and the idle
      // timer closes it if they've walked away. The agent can also close it
      // itself via end_conversation.
      awaitingCloseConfirmation = true
      _armIdleClose()
    } else {
      // Detour (e.g. deleting a clashing reminder mid-update) — the original
      // task is still unresolved, so pick it back up.
      setTimeout(() => continueSideAction(`${result.text}`), 1200)
    }
  } else if (result.type === 'error') {
    awaitingReply = false
    addBubble(result.text, 'agent')
    setMicState('idle')
  }
}

// After a mid-conversation detour (create/delete spawned while doing
// something else) completes, nudge the agent to resume the ORIGINAL task
// instead of just leaving the conversation hanging.
export async function continueSideAction(noteText) {
  agentMessages.push({ role: 'user', content: `[${noteText} Continue with what we were doing before.]` })
  setMicState('thinking')
  await _sendToAgent()
}

export function resetConversation() {
  _cancelIdleClose()
  agentMessages = []
  awaitingReply = false
  awaitingCloseConfirmation = false
  lastResultIntent = null
  typeArea.classList.remove('show')
  typeBtn.classList.remove('open')
  chatBubbles.classList.remove('type-open')
  clearBubbles()
  setMicState('idle')
}