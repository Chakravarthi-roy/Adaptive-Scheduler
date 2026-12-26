import { API_BASE } from './config.js'
import { getToken, handle401, isDemo } from './auth.js'
import { currentView } from './views.js'

// ─── Reminders ────────────────────────────────────────────────────────────────
let _allReminders = []

const _esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

function showSkeleton() {
  document.getElementById('reminder-count').textContent = ''
  const bar = c => `<div class="sk ${c}"></div>`
  const hero = currentView === 'reminders'
    ? `<div class="skeleton-card sk-hero">${bar('sk-h1')}${bar('sk-h2')}</div>` : ''
  document.getElementById('reminders-area').innerHTML = hero + Array.from({length: 6}, () =>
    `<div class="skeleton-card sk-row">${bar('sk-title')}${bar('sk-sub')}</div>`).join('')
}

export async function loadReminders() {
  if (currentView === 'settings') return
  showSkeleton()
  try {
    const res = await fetch(`${API_BASE}/reminders`, {
      headers: { 'Authorization': `Bearer ${getToken()}` }
    })
    if (res.status === 401) { handle401(); return }
    _allReminders = await res.json()
    renderReminders(_allReminders)
  } catch (err) {
    console.error('could not load reminders:', err)
    const area = document.getElementById('reminders-area')
    area.innerHTML = `<div class="empty-state"><div class="empty-icon">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
        <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
      </svg></div>
      <p>Couldn't load reminders</p>
      <span>Check your connection and try again</span></div>`
  }
}

function filterReminders(reminders) {
  if (currentView === 'reminders') return reminders.filter(r => !r.done && !r.missed)
  if (currentView === 'missed')    return reminders.filter(r => r.missed && !r.done)
  if (currentView === 'done')      return reminders.filter(r => r.done === true)
  return reminders
}

// REMOVED: a `typeColors` object lived here with its own hex values that
// disagreed with cards.css, which disagreed with backend/scheduler.py. The
// dot's colour now comes from the --accent variable the card already sets
// from its data-type (see cards.css), so there's one place to change a
// type's colour instead of four.

export function renderReminders(allReminders) {
  const reminders = filterReminders(allReminders)
  const area      = document.getElementById('reminders-area')
  const count     = document.getElementById('reminder-count')

  count.textContent = reminders.length > 0 ? reminders.length : ''

  if (reminders.length === 0) {
    const labels = {
      reminders: 'No active reminders yet',
      missed:    'No missed reminders',
      done:      'Nothing marked done yet'
    }
    const hint = currentView === 'reminders' ? 'Tap the mic button and speak' : ''
    area.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
            <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
          </svg>
        </div>
        <p>${labels[currentView] || 'Nothing here'}</p>
        ${hint ? `<span>${hint}</span>` : ''}
      </div>`
    return
  }

  // Upcoming view is sorted soonest first, so the first one is "next up"
  const isUpcoming = currentView === 'reminders'
  const ts = r => r.datetime ? new Date(r.datetime).getTime() : Infinity
  const list = isUpcoming ? [...reminders].sort((a, b) => (ts(a) > ts(b)) - (ts(a) < ts(b))) : reminders

  area.innerHTML = ''
  // Rows scroll inside their own box; the heading and "next up" stay put
  const scroller = document.createElement('div')
  scroller.className = 'list-scroll'
  list.forEach((r, i) => {
    const d = r.datetime ? new Date(r.datetime) : null
    const time = d ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '--:--'
    const day  = d ? d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : 'No time set'
    const people = Array.isArray(r.participants) ? r.participants.join(', ') : ''
    const details = [r.location, people].filter(Boolean).map(_esc).join(' · ')
    const hero = isUpcoming && i === 0

    const card = document.createElement('div')
    card.className = `card${hero ? ' next-up' : ''}${r.done ? ' is-done' : ''}${r.missed && !r.done ? ' is-missed' : ''}${isDemo() ? ' demo-reminder' : ''}${r.is_demo_reminder === true ? ' demo-visitor-card' : ''}`
    card.dataset.type = r.type
    card.style.animationDelay = `${Math.min(i, 8) * 35}ms`
    const id = _esc(r.id)
    const actions = `
      <div class="card-actions">
        ${!r.done && currentView !== 'missed' ? `<button class="done-btn" onclick="markDone('${id}')"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg><span>Mark as done</span></button>` : ''}
        <button class="delete-btn" onclick="deleteReminder('${id}')"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15"/></svg><span>Delete</span></button>
        <span class="tag tag-${_esc(r.type)}">${_esc(r.type)}</span>
        ${r.repeat && r.repeat !== 'none' ? `<span class="tag tag-rec">${_esc(r.repeat)}</span>` : ''}
      </div>`
    card.innerHTML = hero ? `
      <button class="more-btn" aria-label="Options" aria-expanded="false" onclick="toggleCard(this)">⋮</button>
      <div class="next-label">Next up</div>
      <div class="ctitle">${_esc(r.title)}</div>
      <div class="ctime">${d ? `${day} · ${time}` : day}</div>
      <div class="csub">${details}</div>
      ${actions}` : `
      <div class="card-row">
        <span class="cbody"><span class="ctitle">${_esc(r.title)}</span><span class="csub">${details}</span></span>
        <span class="cwhen"><span class="ctime">${time}</span><span class="cday">${day}</span></span>
      </div>
      <button class="row-more" aria-label="Options" aria-expanded="false" onclick="toggleCard(this)">⋮</button>
      ${actions}`
    ;(hero ? area : scroller).appendChild(card)
  })
  area.appendChild(scroller)
}

// One card open at a time; tapping it again closes it
export function toggleCard(btn) {
  const card = btn.closest('.card')
  const open = !card.classList.contains('open')
  document.querySelectorAll('.card.open').forEach(c => {
    c.classList.remove('open')
    c.querySelector('[aria-expanded]')?.setAttribute('aria-expanded', 'false')
  })
  card.classList.toggle('open', open)
  // Open upwards when the row is close to the bottom bar
  const box = card.closest('.list-scroll')?.getBoundingClientRect()
  const rect = card.getBoundingClientRect()
  card.classList.toggle('up', !!box && rect.bottom + 120 > box.bottom && rect.top - 120 > box.top)
  btn.setAttribute('aria-expanded', String(open))
}

export async function deleteReminder(id) {
  if (!confirm('Delete this reminder?')) return
  try {
    const res = await fetch(`${API_BASE}/reminders/${id}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${getToken()}` }
    })
    if (res.status === 401) { handle401(); return }
    if (!res.ok) { alert('Could not delete this reminder.'); return }
    loadReminders()
  } catch (err) {
    console.error('delete failed:', err)
    alert('Could not delete this reminder.')
  }
}

export async function markDone(id) {
  await fetch(`${API_BASE}/reminders/${id}/done`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${getToken()}` }
  })
  loadReminders()
}
// ─── Menus: long press to open (touch), tap outside to close ─────────────────
let _pressTimer = null, _pressStart = null, _longPressed = false
const _cancelPress = () => clearTimeout(_pressTimer)

document.addEventListener('pointerdown', e => {
  _longPressed = false
  _cancelPress()
  const row = e.target.closest('.card-row')
  if (!row || e.pointerType === 'mouse') return
  _pressStart = { x: e.clientX, y: e.clientY }
  _pressTimer = setTimeout(() => {
    _longPressed = true
    if (!row.closest('.card').classList.contains('open')) toggleCard(row)
    if (navigator.vibrate) navigator.vibrate(30)
  }, 500)
})
document.addEventListener('pointermove', e => {
  if (_pressStart && Math.hypot(e.clientX - _pressStart.x, e.clientY - _pressStart.y) > 10) _cancelPress()
})
document.addEventListener('pointerup', _cancelPress)
document.addEventListener('pointercancel', _cancelPress)   // fires when the list scrolls
document.addEventListener('contextmenu', e => { if (e.target.closest('.card-row')) e.preventDefault() })

document.addEventListener('click', e => {
  if (_longPressed) { _longPressed = false; return }   // the release after a long press
  if (e.target.closest('.more-btn, .row-more, .card-actions')) return
  document.querySelectorAll('.card.open').forEach(c => {
    c.classList.remove('open')
    c.querySelector('[aria-expanded]')?.setAttribute('aria-expanded', 'false')
  })
})