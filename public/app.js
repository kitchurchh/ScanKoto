let qrScanner = null;
let allEvents = [];
let currentRoster = [];
let currentLogs = [];
let cooldown = {};

const QUEUE_KEY = 'scankoto_offline_queue';
const ROSTER_CACHE_KEY = 'scankoto_roster_cache';

// --- ONLINE / OFFLINE NETWORK LISTENER (FR-02 / FR-03) ---
window.addEventListener('online', () => {
  updateNetBadge();
  syncOfflineQueue();
});
window.addEventListener('offline', updateNetBadge);

function updateNetBadge() {
  const badge = document.getElementById('net-status');
  if (!badge) return;
  if (navigator.onLine) {
    badge.textContent = 'ONLINE';
    badge.className = 'net-online';
  } else {
    badge.textContent = 'OFFLINE (LOCAL QUEUE)';
    badge.className = 'net-offline';
  }
  updateQueueUI();
}

function getOfflineQueue() {
  return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
}

function updateQueueUI() {
  const el = document.getElementById('queue-count');
  if (el) el.textContent = `Offline Queue: ${getOfflineQueue().length} pending scans`;
}

// --- OFFICER AUTH ---
function checkSession() {
  const officer = localStorage.getItem('scankoto_officer');
  if (officer) {
    document.getElementById('login-screen').classList.add('hidden');
    document.getElementById('public-portal-screen').classList.add('hidden');
    document.getElementById('main-app').classList.remove('hidden');
    document.getElementById('logged-officer-label').textContent = `Operator: ${officer}`;
    updateNetBadge();
    loadEvents();
  }
}

function handleOfficerLogin(e) {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const pass = document.getElementById('login-password').value;
  if (pass.length >= 6) {
    localStorage.setItem('scankoto_officer', email);
    checkSession();
  } else {
    const err = document.getElementById('login-error');
    err.textContent = 'Invalid credentials (minimum 6 characters).';
    err.classList.remove('hidden');
  }
}

function handleOfficerLogout() {
  stopScanner();
  localStorage.removeItem('scankoto_officer');
  location.reload();
}

// --- FR-06: PRIVACY-SCOPED STUDENT LOOKUP PORTAL ---
async function openPublicPortal() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('public-portal-screen').classList.remove('hidden');
  const res = await fetch('/api/events');
  const events = await res.json();
  const select = document.getElementById('portal-event-select');
  select.innerHTML = events.length
    ? events.map(e => `<option value="${e.event_id}">${e.event_name}</option>`).join('')
    : '<option value="">No Active Events</option>';
}

function backToLogin() {
  document.getElementById('public-portal-screen').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

async function lookupStudentStatus(e) {
  e.preventDefault();
  const eventId = document.getElementById('portal-event-select').value;
  const studentId = document.getElementById('portal-student-id').value.trim();
  const box = document.getElementById('portal-result');
  if (!eventId) return;

  const [logsRes, eventsRes] = await Promise.all([
    fetch(`/api/logs/${eventId}`),
    fetch('/api/events')
  ]);
  const logs = await logsRes.json();
  const events = await eventsRes.json();
  const evt = events.find(ev => ev.event_id === eventId);
  const record = logs.find(l => l.student_id.toLowerCase() === studentId.toLowerCase());

  box.classList.remove('hidden');
  if (!record) {
    box.style.background = '#fff1f2';
    box.style.borderColor = '#fecdd3';
    box.style.color = '#9f1239';
    box.innerHTML = `<strong>No Record Found</strong><br/>Student ID <b>${studentId}</b> has no attendance log for this event.`;
    return;
  }

  let mins = 0;
  if (record.check_out_time) {
    mins = Math.max(0, Math.floor((new Date(record.check_out_time) - new Date(record.check_in_time)) / 60000));
  }
  box.style.background = '#ecfdf5';
  box.style.borderColor = '#a7f3d0';
  box.style.color = '#065f46';
  box.innerHTML = `
    <strong>Student ID: ${record.student_id}</strong><br/>
    Time In: ${new Date(record.check_in_time).toLocaleTimeString()}<br/>
    Time Out: ${record.check_out_time ? new Date(record.check_out_time).toLocaleTimeString() : 'Active / Pending'}<br/>
    Rendered: <b>${mins} mins</b> (Required: ${evt?.min_duration_minutes || 0} mins)<br/>
    Status: <b>${record.status}</b>
  `;
}

// --- NAVIGATION ---
function switchTab(tab) {
  ['dashboard', 'create', 'scanner'].forEach(t => {
    document.getElementById(`tab-${t}`).classList.add('hidden');
    document.getElementById(`btn-${t}`).classList.remove('active');
  });
  document.getElementById(`tab-${tab}`).classList.remove('hidden');
  document.getElementById(`btn-${tab}`).classList.add('active');

  if (tab !== 'scanner') stopScanner();
  if (tab === 'scanner') {
    const sel = document.getElementById('event-select');
    document.getElementById('scanner-event-label').textContent = sel.options[sel.selectedIndex]?.text || 'Field QR Scanner';
    updateQueueUI();
  }
  if (tab === 'dashboard') loadLogs();
}

// --- EVENTS, ROSTER PRE-CACHING & LOCKING ---
async function loadEvents() {
  const res = await fetch('/api/events');
  allEvents = await res.json();
  const select = document.getElementById('event-select');
  select.innerHTML = allEvents.length
    ? allEvents.map(e => `<option value="${e.event_id}">${e.event_name} ${e.is_locked ? '(LOCKED)' : ''}</option>`).join('')
    : '<option value="">No Events Found</option>';
  await onEventChange();
}

async function onEventChange() {
  const eventId = document.getElementById('event-select').value;
  if (!eventId) return;

  const evt = allEvents.find(e => e.event_id === eventId);
  const lockBtn = document.getElementById('btn-lock');
  if (lockBtn && evt) {
    lockBtn.textContent = evt.is_locked ? 'Unlock Event' : 'Lock Event';
  }

  // FR-02: Pre-cache event_roster locally for offline lookup & fuzzy search
  try {
    const res = await fetch(`/api/roster/${eventId}`);
    currentRoster = await res.json();
    const cache = JSON.parse(localStorage.getItem(ROSTER_CACHE_KEY) || '{}');
    cache[eventId] = currentRoster;
    localStorage.setItem(ROSTER_CACHE_KEY, JSON.stringify(cache));
  } catch {
    const cache = JSON.parse(localStorage.getItem(ROSTER_CACHE_KEY) || '{}');
    currentRoster = cache[eventId] || [];
  }

  await loadLogs();
}

async function toggleEventLock() {
  const eventId = document.getElementById('event-select').value;
  const evt = allEvents.find(e => e.event_id === eventId);
  if (!evt) return;

  const nextState = !evt.is_locked;
  await fetch(`/api/events/${eventId}/lock`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_locked: nextState })
  });
  await loadEvents();
}

async function handleCreateEvent(e) {
  e.preventDefault();
  const name = document.getElementById('event-name').value.trim();
  const minMins = parseInt(document.getElementById('min-mins').value, 10) || 0;
  const file = document.getElementById('csv-file').files[0];

  const text = await file.text();
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  const roster = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map(c => c.replace(/^"|"$/g, '').trim());
    if (cols[0]) {
      roster.push({
        student_id: cols[0],
        full_name: cols[1] || 'Unknown',
        program: cols[2] || '',
        year_level: cols[3] || ''
      });
    }
  }

  const event_id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString().slice(-4);

  const res = await fetch('/api/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_id, event_name: name, min_duration_minutes: minMins, roster })
  });

  if (res.ok) {
    alert('Event saved & roster pre-cached!');
    e.target.reset();
    await loadEvents();
    switchTab('dashboard');
  } else {
    alert('Error saving event.');
  }
}

async function loadLogs() {
  const eventId = document.getElementById('event-select').value;
  const tbody = document.getElementById('logs-table');
  if (!eventId) {
    tbody.innerHTML = '<tr><td colspan="7">Create an event first.</td></tr>';
    return;
  }

  const evt = allEvents.find(e => e.event_id === eventId);
  document.getElementById('event-meta').textContent =
    `Session: ${eventId} · Required: ${evt?.min_duration_minutes || 0} mins · Status: ${evt?.is_locked ? 'LOCKED' : 'ACTIVE'}`;

  const res = await fetch(`/api/logs/${eventId}`);
  currentLogs = await res.json();

  const rosterMap = Object.fromEntries(currentRoster.map(r => [r.student_id, r.full_name]));
  const clearedCount = currentLogs.filter(l => l.status === 'Completed / Valid' || l.status === 'Officer Override (Valid)').length;
  const activeIn = currentLogs.filter(l => !l.check_out_time).length;

  document.getElementById('stat-total').textContent = `${currentLogs.length} / ${currentRoster.length}`;
  document.getElementById('stat-in').textContent = activeIn;
  document.getElementById('stat-cleared').textContent = clearedCount;

  tbody.innerHTML = currentLogs.length
    ? currentLogs.map(log => {
      const mins = log.check_out_time
        ? Math.max(0, Math.floor((new Date(log.check_out_time) - new Date(log.check_in_time)) / 60000))
        : 0;
      const fullName = rosterMap[log.student_id] || 'Unregistered Student';
      return `
        <tr>
          <td><strong>${log.student_id}</strong></td>
          <td>${fullName}</td>
          <td>${new Date(log.check_in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</td>
          <td>${log.check_out_time ? new Date(log.check_out_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}</td>
          <td>${mins}m</td>
          <td>${log.status}</td>
          <td><button class="btn-xs" onclick="overrideRecord(${log.record_id})">Override</button></td>
        </tr>
      `;
    }).join('')
    : '<tr><td colspan="7">No scans recorded yet.</td></tr>';
}

// --- FR-04: OFFICER AUDIT OVERRIDE (BR-06) ---
async function overrideRecord(recordId) {
  const reason = prompt('Enter Officer Audit Override reason (e.g., Validated early exit):');
  if (!reason) return;
  await fetch(`/api/logs/${recordId}/override`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'Officer Override (Valid)', override_reason: reason })
  });
  loadLogs();
}

// --- FR-01: LEVENSHTEIN FUZZY SUGGESTION FOR MANUAL ID ---
function levenshtein(a, b) {
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      m[i][j] = a[i - 1] === b[j - 1]
        ? m[i - 1][j - 1]
        : 1 + Math.min(m[i - 1][j], m[i][j - 1], m[i - 1][j - 1]);
    }
  }
  return m[a.length][b.length];
}

function checkFuzzyMatch(val) {
  const input = val.trim();
  const box = document.getElementById('fuzzy-suggestion');
  if (input.length < 4 || !currentRoster.length) {
    box.classList.add('hidden');
    return;
  }

  const exact = currentRoster.find(r => r.student_id === input);
  if (exact) {
    box.innerHTML = `Matched Roster: <strong>${exact.student_id}</strong> — ${exact.full_name}`;
    box.classList.remove('hidden');
    return;
  }

  let best = null;
  let bestDist = 3;
  for (const r of currentRoster) {
    const d = levenshtein(input, r.student_id);
    if (d < bestDist) {
      bestDist = d;
      best = r;
    }
  }

  if (best) {
    box.innerHTML = `Did you mean <a href="#" onclick="applySuggestion('${best.student_id}'); return false;"><strong>${best.student_id}</strong> (${best.full_name})</a>?`;
    box.classList.remove('hidden');
  } else {
    box.classList.add('hidden');
  }
}

function applySuggestion(id) {
  document.getElementById('manual-id').value = id;
  checkFuzzyMatch(id);
}

// --- FR-01 / FR-02 / FR-03: SCANNER & OFFLINE QUEUE ---
async function submitScan(rawId) {
  const studentId = rawId.trim();
  const eventId = document.getElementById('event-select').value;
  if (!eventId || !studentId) return alert('Select or create an event first!');

  const now = Date.now();
  // FR-01: 15-second duplicate scan cooldown (BR-05)
  if (cooldown[studentId] && now - cooldown[studentId] < 15000) {
    showScanBox('THROTTLED (15s Cooldown)', studentId, 'Duplicate scan ignored.');
    return;
  }
  cooldown[studentId] = now;

  const payload = { event_id: eventId, student_id: studentId, scanned_at: new Date(now).toISOString() };

  // If offline, queue locally
  if (!navigator.onLine) {
    queueScanOffline(payload);
    return;
  }

  try {
    const res = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    showScanBox(data.action, `${data.student_id} (${data.studentName})`, data.status);
  } catch {
    queueScanOffline(payload);
  }
}

function queueScanOffline(payload) {
  const q = getOfflineQueue();
  q.push(payload);
  localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
  updateQueueUI();
  const match = currentRoster.find(r => r.student_id === payload.student_id);
  showScanBox(
    'QUEUED OFFLINE',
    `${payload.student_id} (${match ? match.full_name : 'Unregistered'})`,
    'Saved locally. Will auto-sync when online.'
  );
}

async function syncOfflineQueue() {
  const q = getOfflineQueue();
  if (!q.length || !navigator.onLine) return;

  const remaining = [];
  for (const item of q) {
    try {
      const res = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item)
      });
      if (!res.ok) remaining.push(item);
    } catch {
      remaining.push(item);
    }
  }
  localStorage.setItem(QUEUE_KEY, JSON.stringify(remaining));
  updateQueueUI();
  loadLogs();
}

function showScanBox(title, subtitle, status) {
  const box = document.getElementById('scan-result');
  box.classList.remove('hidden');
  box.innerHTML = `<strong>${title}</strong><br/>${subtitle}<br/>Status: <b>${status}</b>`;
}

function handleManualInput(e) {
  e.preventDefault();
  const input = document.getElementById('manual-id');
  submitScan(input.value);
  input.value = '';
  document.getElementById('fuzzy-suggestion').classList.add('hidden');
}

function startScanner() {
  if (qrScanner) return;
  qrScanner = new Html5Qrcode("reader");
  qrScanner.start(
    { facingMode: "environment" },
    { fps: 10, qrbox: 220 },
    (text) => submitScan(text),
    () => {}
  ).catch(err => alert('Camera error: ' + err));
}

function stopScanner() {
  if (qrScanner) {
    qrScanner.stop().then(() => {
      qrScanner.clear();
      qrScanner = null;
    });
  }
}

// --- FR-05 / DF-05: TWO-TIER STACKED LCO .XLSX CLEARANCE REPORT ---
function exportLCOExcel() {
  const eventId = document.getElementById('event-select').value;
  const evt = allEvents.find(e => e.event_id === eventId);
  if (!evt || !currentLogs.length) return alert('No attendance records to export.');

  const reqMins = evt.min_duration_minutes || 0;
  const rosterMap = Object.fromEntries(currentRoster.map(r => [r.student_id, r.full_name]));

  const enriched = currentLogs.map(l => {
    const mins = l.check_out_time
      ? Math.max(0, Math.floor((new Date(l.check_out_time) - new Date(l.check_in_time)) / 60000))
      : 0;
    const isCleared = l.status === 'Officer Override (Valid)' || (l.check_out_time && mins >= reqMins);
    return {
      student_id: l.student_id,
      full_name: rosterMap[l.student_id] || 'Unregistered Student',
      minutes: mins,
      isCleared
    };
  }).sort((a, b) => a.student_id.localeCompare(b.student_id));

  const cleared = enriched.filter(s => s.isCleared);
  const notCleared = enriched.filter(s => !s.isCleared);

  // DF-05 4-column stacked clearance format: NO, ID NUMBER, FULL NAME, TOTAL MINUTES
  const sheetRows = [
    [`${evt.event_name.toUpperCase()} — LCO CLEARANCE REPORT (Required: ${reqMins} mins)`],
    [],
    ['TIER 1: CLEARED STUDENTS'],
    ['NO', 'ID NUMBER', 'FULL NAME', 'TOTAL MINUTES'],
    ...cleared.map((s, idx) => [idx + 1, s.student_id, s.full_name, s.minutes]),
    [],
    ['TIER 2: NOT CLEARED / INCOMPLETE'],
    ['NO', 'ID NUMBER', 'FULL NAME', 'TOTAL MINUTES'],
    ...notCleared.map((s, idx) => [idx + 1, s.student_id, s.full_name, s.minutes])
  ];

  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Clearance Report');
  XLSX.writeFile(wb, `LCO_Clearance_${evt.event_id}.xlsx`);
}

// Boot
checkSession();