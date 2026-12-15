let authMode = 'signin';
let pendingSession = null;
let enrolledFactorId = null;
let qrScanner = null;
let allEvents = [];
let currentRoster = [];
let currentLogs = [];
let currentAnomalies = [];
let cooldown = {};
let activeEventId = null;

const QUEUE_KEY = 'scankoto_offline_queue';
const ROSTER_CACHE_KEY = 'scankoto_roster_cache';
const SCAN_COOLDOWN_MS = 5 * 60 * 1000;
const CHUNK_SIZE = 50;
const CSU_ID_REGEX = /^2\d{2}-\d{5,6}$/;

if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist().catch(() => {});
}

// --- WEB AUDIO API CHIMES ---
function playBeep(type = 'ok') {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = type === 'ok' ? 880 : 320;
    osc.type = type === 'ok' ? 'sine' : 'triangle';
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    osc.start();
    osc.stop(ctx.currentTime + (type === 'ok' ? 0.14 : 0.25));
  } catch {}
}

// --- FORMAT MANILA UTC+8 TIMESTAMP ---
function formatManilaTime(isoStr) {
  if (!isoStr) return '—';
  return new Date(isoStr).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

// --- NETWORK STATUS & RE-SYNC ---
window.addEventListener('online', () => {
  updateNetBadge();
  syncOfflineQueue();
});
window.addEventListener('offline', updateNetBadge);

function updateNetBadge() {
  const isOnline = navigator.onLine;
  ['net-status', 'committee-net-status'].forEach(id => {
    const badge = document.getElementById(id);
    if (!badge) return;
    badge.textContent = isOnline ? 'ONLINE' : 'OFFLINE (LOCAL QUEUE)';
    badge.className = isOnline ? 'net-online' : 'net-offline';
  });
  updateQueueUI();
}

function getOfflineQueue() {
  return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
}

function updateQueueUI() {
  const count = getOfflineQueue().length;
  ['queue-count', 'committee-queue-count'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = `Offline Queue: ${count} pending scans`;
  });
}

// --- SIGN IN / CREATE ACCOUNT + MANDATORY AAL2 TOTP 2FA ---
function setAuthMode(mode) {
  authMode = mode;
  const isSignup = mode === 'signup';

  document.getElementById('tab-signin').classList.toggle('active', !isSignup);
  document.getElementById('tab-signup').classList.toggle('active', isSignup);

  document.getElementById('auth-badge').textContent = isSignup
    ? 'OPERATOR REGISTRATION // STEP 1 OF 2'
    : 'OPERATOR ACCESS TERMINAL';
  document.getElementById('auth-heading').textContent = isSignup
    ? 'Create Account'
    : 'SCANKOTO Console';
  document.getElementById('auth-subtext').textContent = isSignup
    ? 'Register an operator account (Authenticator 2FA required next)'
    : 'Authenticate to manage attendance sessions';

  document.getElementById('min-chars-hint').classList.toggle('hidden', !isSignup);
  document.getElementById('confirm-pass-group').classList.toggle('hidden', !isSignup);
  document.getElementById('login-confirm-password').required = isSignup;

  document.getElementById('auth-submit-btn').textContent = isSignup
    ? 'Create Account & Setup 2FA'
    : 'Continue';

  document.getElementById('login-msg').classList.add('hidden');
}

function checkSession() {
  const params = new URLSearchParams(window.location.search);
  const portalEvent = params.get('portal');
  const scannerEvent = params.get('scanner');

  if (portalEvent) {
    openPublicPortal(portalEvent);
    return;
  }
  if (scannerEvent) {
    openCommitteeScanner(scannerEvent);
    return;
  }

  const officer = localStorage.getItem('scankoto_officer');
  if (officer) {
    document.getElementById('login-screen').classList.add('hidden');
    document.getElementById('totp-screen').classList.add('hidden');
    document.getElementById('public-portal-screen').classList.add('hidden');
    document.getElementById('committee-scanner-screen').classList.add('hidden');
    document.getElementById('main-app').classList.remove('hidden');
    document.getElementById('logged-officer-label').textContent = `Operator: ${officer}`;
    updateNetBadge();
    loadEvents().then(() => syncOfflineQueue());
  }
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  const confirmPass = document.getElementById('login-confirm-password').value;
  const msgEl = document.getElementById('login-msg');
  const btn = document.getElementById('auth-submit-btn');

  msgEl.classList.add('hidden');

  if (authMode === 'signup' && password !== confirmPass) {
    msgEl.textContent = 'Passwords do not match.';
    msgEl.className = 'auth-msg';
    msgEl.classList.remove('hidden');
    return;
  }

  btn.disabled = true;
  btn.textContent = authMode === 'signin' ? 'Authenticating...' : 'Creating Account...';

  const endpoint = authMode === 'signin' ? '/api/auth/signin' : '/api/auth/signup';
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();

    if (!res.ok) {
      msgEl.textContent = data.error || 'Authentication failed.';
      msgEl.className = 'auth-msg';
      msgEl.classList.remove('hidden');
      return;
    }

    if (!data.session) {
      msgEl.textContent = 'Account created! Check your email to verify, then Sign In to setup 2FA.';
      msgEl.className = 'auth-msg success';
      msgEl.classList.remove('hidden');
      setAuthMode('signin');
      return;
    }

    pendingSession = { email: data.user?.email || email, session: data.session };

    if (authMode === 'signin' && data.requiresMfaVerify && data.factorId) {
      enrolledFactorId = data.factorId;
      showTotpChallengeScreen();
    } else {
      await startTOTPEnrollment();
    }
  } catch {
    msgEl.textContent = 'Network error. Check server connection.';
    msgEl.className = 'auth-msg';
    msgEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = authMode === 'signin' ? 'Continue' : 'Create Account & Setup 2FA';
  }
}

function showTotpChallengeScreen() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('totp-screen').classList.remove('hidden');
  document.getElementById('totp-enroll-wrapper').classList.add('hidden');
  document.getElementById('totp-badge').textContent = 'AAL2 SECURITY CHALLENGE // STEP 2 OF 2';
  document.getElementById('totp-heading').textContent = 'Two-Factor Authentication';
  document.getElementById('totp-subtext').textContent = 'Enter the 6-digit code from Microsoft / Google Authenticator';
  document.getElementById('totp-verify-btn').textContent = 'Verify & Enter Console';
  document.getElementById('totp-msg').classList.add('hidden');
  document.getElementById('totp-code').value = '';
  document.getElementById('totp-code').focus();
}

async function startTOTPEnrollment() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('totp-screen').classList.remove('hidden');
  document.getElementById('totp-enroll-wrapper').classList.remove('hidden');
  document.getElementById('totp-badge').textContent = 'OPERATOR REGISTRATION // STEP 2 OF 2';
  document.getElementById('totp-heading').textContent = 'Setup Authenticator 2FA';
  document.getElementById('totp-subtext').textContent = 'Scan QR code with Microsoft or Google Authenticator, then enter the 6-digit code';
  document.getElementById('totp-verify-btn').textContent = 'Verify & Complete Setup';
  document.getElementById('totp-msg').classList.add('hidden');
  document.getElementById('totp-code').value = '';

  try {
    const res = await fetch('/api/auth/mfa/enroll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: pendingSession.session.access_token,
        refresh_token: pendingSession.session.refresh_token
      })
    });
    const data = await res.json();
    if (res.ok && data.qr_code) {
      enrolledFactorId = data.factorId;
      const qrBox = document.getElementById('totp-qr-container');
      const svgMatch = data.qr_code.match(/<svg[\s\S]*<\/svg>/i);
      if (svgMatch) {
        qrBox.innerHTML = svgMatch[0];
        const svgEl = qrBox.querySelector('svg');
        if (svgEl) {
          svgEl.style.width = '210px';
          svgEl.style.height = '210px';
        }
      } else {
        qrBox.innerHTML = `<img src="${data.qr_code}" alt="TOTP QR" style="width:210px;height:210px;" />`;
      }
      document.getElementById('totp-secret-text').textContent = `Manual Secret: ${data.secret}`;
    } else {
      document.getElementById('totp-secret-text').textContent =
        data.error || 'Enable TOTP MFA in Supabase Dashboard (Auth -> Multi-Factor).';
    }
  } catch {
    document.getElementById('totp-secret-text').textContent = 'Could not load TOTP QR code.';
  }
}

async function handleVerifyTOTP(e) {
  e.preventDefault();
  const code = document.getElementById('totp-code').value.trim();
  const msgEl = document.getElementById('totp-msg');
  const btn = document.getElementById('totp-verify-btn');

  msgEl.classList.add('hidden');

  if (!enrolledFactorId || !pendingSession) {
    msgEl.textContent = 'Authenticator factor not initialized. Please sign in again.';
    msgEl.classList.remove('hidden');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Verifying Code...';

  try {
    const res = await fetch('/api/auth/mfa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: pendingSession.session.access_token,
        refresh_token: pendingSession.session.refresh_token,
        factorId: enrolledFactorId,
        code
      })
    });
    const data = await res.json();
    if (res.ok) {
      localStorage.setItem('scankoto_officer', pendingSession.email);
      checkSession();
    } else {
      msgEl.textContent = data.error || 'Invalid 6-digit authenticator code.';
      msgEl.classList.remove('hidden');
    }
  } catch {
    msgEl.textContent = 'Network error while verifying 2FA code.';
    msgEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify Code';
  }
}

function cancelMfaToLogin() {
  pendingSession = null;
  enrolledFactorId = null;
  document.getElementById('totp-screen').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
}

function handleOfficerLogout() {
  stopScanner();
  localStorage.removeItem('scankoto_officer');
  location.reload();
}

// --- SHARED COMMITTEE SCANNER LINK (?scanner=EVENT_ID) ---
async function openCommitteeScanner(eventId) {
  activeEventId = eventId;
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('main-app').classList.add('hidden');
  document.getElementById('committee-scanner-screen').classList.remove('hidden');
  updateNetBadge();

  try {
    const [eventsRes, rosterRes] = await Promise.all([
      fetch('/api/events'),
      fetch(`/api/roster/${eventId}`)
    ]);
    allEvents = await eventsRes.json();
    currentRoster = await rosterRes.json();
    const cache = JSON.parse(localStorage.getItem(ROSTER_CACHE_KEY) || '{}');
    cache[eventId] = currentRoster;
    localStorage.setItem(ROSTER_CACHE_KEY, JSON.stringify(cache));
  } catch {
    const cache = JSON.parse(localStorage.getItem(ROSTER_CACHE_KEY) || '{}');
    currentRoster = cache[eventId] || [];
  }

  const evt = allEvents.find(e => e.event_id === eventId);
  document.getElementById('committee-event-title').textContent = evt ? evt.event_name : `Session: ${eventId}`;
  const isLocked = evt?.is_locked;
  document.getElementById('committee-event-status').textContent = isLocked
    ? 'Status: LOCKED / ARCHIVED'
    : `Status: ACTIVE · Required Duration: ${evt?.min_duration_minutes || 0} mins · 5-Min Cooldown`;

  if (isLocked) {
    document.getElementById('committee-locked-banner').classList.remove('hidden');
    document.getElementById('committee-scanner-controls').classList.add('hidden');
  }
}

function copyCommitteeScannerLink() {
  const eventId = activeEventId || document.getElementById('event-select').value;
  if (!eventId) return alert('Select an event first!');
  const link = `${window.location.origin}/?scanner=${encodeURIComponent(eventId)}`;
  navigator.clipboard.writeText(link)
    .then(() => alert(`Committee Field Scanner link copied!\n${link}`))
    .catch(() => prompt('Copy this Committee Scanner link:', link));
}

// --- SCR-07: STUDENT VERIFICATION PORTAL ---
async function openPublicPortal(preselectedEventId = null) {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('main-app').classList.add('hidden');
  document.getElementById('public-portal-screen').classList.remove('hidden');

  const res = await fetch('/api/events');
  const events = await res.json();
  const select = document.getElementById('portal-event-select');
  select.innerHTML = events.length
    ? events.map(e => `<option value="${e.event_id}" ${e.event_id === preselectedEventId ? 'selected' : ''}>${e.event_name}</option>`).join('')
    : '<option value="">No Active Events</option>';
}

function copyStudentPortalLink() {
  const eventId = activeEventId || document.getElementById('event-select').value;
  if (!eventId) return alert('Select an event first!');
  const link = `${window.location.origin}/?portal=${encodeURIComponent(eventId)}`;
  navigator.clipboard.writeText(link)
    .then(() => alert(`Student Verification Portal link copied!\n${link}`))
    .catch(() => prompt('Copy this Student Portal link:', link));
}

function backToLogin() {
  window.location.href = window.location.pathname;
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
    box.className = 'result-box warn';
    box.innerHTML = `<strong>No Record Found</strong><br/>Student ID <b>${studentId}</b> has no attendance log for this event.`;
    return;
  }

  let mins = 0;
  if (record.check_out_time) {
    mins = Math.max(0, Math.floor((new Date(record.check_out_time) - new Date(record.check_in_time)) / 60000));
  }
  box.className = 'result-box';
  box.innerHTML = `
    <strong>Student ID: ${record.student_id}</strong><br/>
    Time In: ${formatManilaTime(record.check_in_time)}<br/>
    Time Out: ${record.check_out_time ? formatManilaTime(record.check_out_time) : 'Active / Pending'}<br/>
    Rendered: <b>${mins} mins</b> (Required: ${evt?.min_duration_minutes || 0} mins)<br/>
    Status: <b>${record.status}</b>
  `;
}

// --- NAVIGATION ---
function switchTab(tab) {
  ['dashboard', 'events', 'create', 'scanner'].forEach(t => {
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
  if (tab === 'events') renderManageEventsTable();
  if (tab === 'dashboard') loadLogs();
}

// --- CREATE SESSION PRESETS & CSV TEMPLATE ---
function setDurationPreset(mins, btnEl) {
  document.getElementById('min-mins').value = mins;
  document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  updateDurationPreview(mins);
}

function updateDurationPreview(val) {
  const mins = Math.max(0, parseInt(val, 10) || 0);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  document.getElementById('rendered-time-preview').textContent =
    `REQUIRED: ${mins} MINS (${hrs} HR ${rem} MINS)`;
}

function downloadCSVTemplate() {
  const csvContent =
    'student_id,full_name,program,year_level\n' +
    '231-001012,Juan Dela Cruz,BS Information Systems,3\n' +
    '231-001045,Maria Clara Santos,BS Computer Science,2\n';
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'SCANKOTO_Roster_Template.csv';
  a.click();
  URL.revokeObjectURL(url);
}

// --- EVENTS, ROSTER PRE-CACHING & ARCHIVING ---
async function loadEvents() {
  const res = await fetch('/api/events');
  allEvents = await res.json();
  const select = document.getElementById('event-select');
  select.innerHTML = allEvents.length
    ? allEvents.map(e => `<option value="${e.event_id}">${e.event_name} ${e.is_locked ? '[ARCHIVED]' : ''}</option>`).join('')
    : '<option value="">No Events Found</option>';
  renderManageEventsTable();
  await onEventChange();
}

function renderManageEventsTable() {
  const tbody = document.getElementById('events-manage-table');
  if (!tbody) return;
  tbody.innerHTML = allEvents.length
    ? allEvents.map(ev => `
      <tr>
        <td><strong>${ev.event_name}</strong><br/><small style="color:#64748b">${ev.description || ev.event_id}</small></td>
        <td>${ev.event_date ? formatManilaTime(ev.event_date) + ' · ' : ''}${ev.min_duration_minutes} mins</td>
        <td>${ev.is_locked ? 'Archived / Locked' : 'Active'}</td>
        <td style="display:flex; gap:6px; flex-wrap:wrap;">
          <button class="btn-xs" onclick="copyLinkByEvent('${ev.event_id}', 'scanner')">Scanner Link</button>
          <button class="btn-xs" onclick="copyLinkByEvent('${ev.event_id}', 'portal')">Student Portal</button>
          <button class="btn-xs" onclick="toggleEventLockById('${ev.event_id}', ${!ev.is_locked})">
            ${ev.is_locked ? 'Unlock' : 'Stop & Lock'}
          </button>
        </td>
      </tr>
    `).join('')
    : '<tr><td colspan="4">No events created yet.</td></tr>';
}

function copyLinkByEvent(eventId, mode) {
  const link = `${window.location.origin}/?${mode}=${encodeURIComponent(eventId)}`;
  navigator.clipboard.writeText(link)
    .then(() => alert(`Copied ${mode === 'scanner' ? 'Committee Scanner' : 'Student Portal'} link!\n${link}`))
    .catch(() => prompt('Copy link:', link));
}

async function downloadOfflineData() {
  const eventId = activeEventId || document.getElementById('event-select')?.value;
  if (!eventId) return alert('Select an event first!');
  try {
    const res = await fetch(`/api/roster/${eventId}`);
    currentRoster = await res.json();
    const cache = JSON.parse(localStorage.getItem(ROSTER_CACHE_KEY) || '{}');
    cache[eventId] = currentRoster;
    localStorage.setItem(ROSTER_CACHE_KEY, JSON.stringify(cache));
    alert(`Downloaded & cached ${currentRoster.length} student records for offline scanning.`);
  } catch {
    alert('Failed to download offline roster. Check internet connection.');
  }
}

async function onEventChange() {
  const eventId = document.getElementById('event-select').value;
  if (!eventId) return;
  activeEventId = eventId;

  const evt = allEvents.find(e => e.event_id === eventId);
  const lockBtn = document.getElementById('btn-lock');
  if (lockBtn && evt) {
    lockBtn.textContent = evt.is_locked ? 'Unlock Event' : 'Stop & Lock Event';
  }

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
  await toggleEventLockById(eventId, !evt.is_locked);
}

async function toggleEventLockById(eventId, nextState) {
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
  const description = document.getElementById('event-desc').value.trim();
  const eventDate = document.getElementById('event-date').value;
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
    body: JSON.stringify({
      event_id,
      event_name: name,
      description,
      event_date: eventDate ? new Date(eventDate).toISOString() : null,
      min_duration_minutes: minMins,
      roster
    })
  });

  if (res.ok) {
    alert('Session launched & roster pre-cached!');
    e.target.reset();
    updateDurationPreview(60);
    await loadEvents();
    switchTab('dashboard');
  } else {
    alert('Error launching session.');
  }
}

async function loadLogs() {
  const eventId = document.getElementById('event-select').value;
  const tbody = document.getElementById('logs-table');
  if (!eventId) {
    tbody.innerHTML = '<tr><td colspan="7">Create a session first.</td></tr>';
    return;
  }

  const evt = allEvents.find(e => e.event_id === eventId);
  document.getElementById('event-meta').textContent =
    `Session: ${eventId} · Required: ${evt?.min_duration_minutes || 0} mins · State: ${evt?.is_locked ? 'LOCKED' : 'ACTIVE'}`;

  const [logsRes, anomRes] = await Promise.all([
    fetch(`/api/logs/${eventId}`),
    fetch(`/api/anomalies/${eventId}`)
  ]);
  currentLogs = await logsRes.json();
  currentAnomalies = anomRes.ok ? await anomRes.json() : [];

  const clearedCount = currentLogs.filter(l => l.status === 'Completed / Valid' || l.status === 'Officer Override (Valid)').length;
  const activeIn = currentLogs.filter(l => !l.check_out_time).length;

  document.getElementById('stat-total').textContent = `${currentLogs.length} / ${currentRoster.length}`;
  document.getElementById('stat-in').textContent = activeIn;
  document.getElementById('stat-cleared').textContent = clearedCount;
  document.getElementById('stat-anomalies').textContent = currentAnomalies.length;

  renderLogsTable();
}

function renderLogsTable() {
  const tbody = document.getElementById('logs-table');
  const query = (document.getElementById('search-filter')?.value || '').toLowerCase();
  const statusFilter = document.getElementById('status-filter')?.value || 'ALL';
  const rosterMap = Object.fromEntries(currentRoster.map(r => [r.student_id, r.full_name]));

  const filtered = currentLogs.filter(log => {
    const name = (rosterMap[log.student_id] || 'Unregistered Student').toLowerCase();
    const matchesSearch = log.student_id.toLowerCase().includes(query) || name.includes(query);
    const matchesStatus = statusFilter === 'ALL' || log.status.includes(statusFilter);
    return matchesSearch && matchesStatus;
  });

  tbody.innerHTML = filtered.length
    ? filtered.map(log => {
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
    : '<tr><td colspan="7">No matching records found.</td></tr>';
}

async function overrideRecord(recordId) {
  const reason = prompt('Enter Officer Audit Override reason:');
  if (!reason) return;
  await fetch(`/api/logs/${recordId}/override`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'Officer Override (Valid)', override_reason: reason })
  });
  loadLogs();
}

// --- LEVENSHTEIN FUZZY MATCH ---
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

function checkFuzzyMatch(val, boxId = 'fuzzy-suggestion', inputId = 'manual-id') {
  const input = val.trim();
  const box = document.getElementById(boxId);
  if (!box) return;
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
    box.innerHTML = `Did you mean <a href="#" onclick="applySuggestion('${best.student_id}', '${inputId}', '${boxId}'); return false;"><strong>${best.student_id}</strong> (${best.full_name})</a>?`;
    box.classList.remove('hidden');
  } else {
    box.classList.add('hidden');
  }
}

function applySuggestion(id, inputId, boxId) {
  document.getElementById(inputId).value = id;
  checkFuzzyMatch(id, boxId, inputId);
}

// --- QR SCANNER, 5-MIN COOLDOWN & CHUNKED OFFLINE SYNC ---
async function submitScan(rawId, resultBoxId = 'scan-result') {
  const eventId = activeEventId || document.getElementById('event-select')?.value;
  if (!eventId || !rawId.trim()) return alert('Select or create a session first!');

  const evt = allEvents.find(e => e.event_id === eventId);
  if (evt?.is_locked) {
    playBeep('warn');
    showScanBox('SESSION LOCKED', rawId.trim(), 'Scanning link is locked by the organizer.', 'warn', resultBoxId);
    return;
  }

  const idMatch = rawId.trim().match(/2\d{2}-\d{5,6}/);
  if (!idMatch || !CSU_ID_REGEX.test(idMatch[0])) {
    playBeep('warn');
    showScanBox('INVALID QR FORMAT', rawId.trim(), 'Must contain 2XX-XXXXX or 2XX-XXXXXX format.', 'warn', resultBoxId);
    return;
  }
  const studentId = idMatch[0];

  const now = Date.now();
  if (cooldown[studentId] && now - cooldown[studentId] < SCAN_COOLDOWN_MS) {
    const secsLeft = Math.ceil((SCAN_COOLDOWN_MS - (now - cooldown[studentId])) / 1000);
    playBeep('warn');
    showScanBox('5-MIN COOLDOWN ACTIVE', studentId, `Wait ${secsLeft}s before scanning again for Check-Out.`, 'warn', resultBoxId);
    return;
  }
  cooldown[studentId] = now;

  const payload = { event_id: eventId, student_id: studentId, scanned_at: new Date(now).toISOString() };

  if (!navigator.onLine) {
    queueScanOffline(payload, resultBoxId);
    return;
  }

  try {
    const res = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    const tone = data.tone || (res.ok ? 'ok' : 'warn');
    playBeep(tone);
    showScanBox(data.action, `${data.student_id} (${data.studentName})`, data.status, tone, resultBoxId);
  } catch {
    queueScanOffline(payload, resultBoxId);
  }
}

function queueScanOffline(payload, resultBoxId = 'scan-result') {
  const q = getOfflineQueue();
  q.push(payload);
  localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
  updateQueueUI();
  playBeep('ok');
  const match = currentRoster.find(r => r.student_id === payload.student_id);
  showScanBox(
    'QUEUED OFFLINE',
    `${payload.student_id} (${match ? match.full_name : 'Unregistered'})`,
    'Saved locally. Will auto-sync in 50-record batches when online.',
    'warn',
    resultBoxId
  );
}

async function syncOfflineQueue() {
  const q = getOfflineQueue();
  if (!q.length || !navigator.onLine) return;

  const sorted = [...q].sort((a, b) => new Date(a.scanned_at) - new Date(b.scanned_at));
  const remaining = [];

  for (let i = 0; i < sorted.length; i += CHUNK_SIZE) {
    const batch = sorted.slice(i, i + CHUNK_SIZE);
    for (const item of batch) {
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
  }

  localStorage.setItem(QUEUE_KEY, JSON.stringify(remaining));
  updateQueueUI();
  if (document.getElementById('event-select')?.value) loadLogs();
}

function showScanBox(title, subtitle, status, tone = 'ok', boxId = 'scan-result') {
  const box = document.getElementById(boxId);
  if (!box) return;
  box.className = tone === 'warn' ? 'result-box warn' : 'result-box';
  box.classList.remove('hidden');
  box.innerHTML = `<strong>${title}</strong><br/>${subtitle}<br/>Status: <b>${status}</b>`;
}

function handleManualInput(e, inputId = 'manual-id', fuzzyId = 'fuzzy-suggestion', resultBoxId = 'scan-result') {
  e.preventDefault();
  const input = document.getElementById(inputId);
  submitScan(input.value, resultBoxId);
  input.value = '';
  const fuzzy = document.getElementById(fuzzyId);
  if (fuzzy) fuzzy.classList.add('hidden');
}

function startScanner(elementId = 'reader') {
  if (qrScanner) return;
  const resultBoxId = elementId === 'committee-reader' ? 'committee-scan-result' : 'scan-result';
  qrScanner = new Html5Qrcode(elementId);
  qrScanner.start(
    { facingMode: "environment" },
    { fps: 15, qrbox: { width: 260, height: 260 } },
    (text) => submitScan(text, resultBoxId),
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

// --- SINGLE-SHEET TWO-TIER LCO .XLSX EXPORT WITH UTC+8 TIMESTAMPS ---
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
      time_in: formatManilaTime(l.check_in_time),
      time_out: l.check_out_time ? formatManilaTime(l.check_out_time) : 'No Check-Out',
      minutes: mins,
      isCleared
    };
  }).sort((a, b) => a.student_id.localeCompare(b.student_id));

  const cleared = enriched.filter(s => s.isCleared);
  const notCleared = enriched.filter(s => !s.isCleared);

  const sheetRows = [
    [`${evt.event_name.toUpperCase()} — LCO CLEARANCE REPORT (Asia/Manila UTC+8)`],
    [`Required Duration: ${reqMins} mins | Total Registered: ${currentRoster.length} | Cleared: ${cleared.length} | Not Cleared: ${notCleared.length}`],
    [],
    ['TIER 1: CLEARED STUDENTS'],
    ['NO', 'ID NUMBER', 'FULL NAME', 'TIME IN (UTC+8)', 'TIME OUT (UTC+8)', 'TOTAL MINUTES'],
    ...cleared.map((s, idx) => [idx + 1, s.student_id, s.full_name, s.time_in, s.time_out, s.minutes]),
    [],
    ['TIER 2: PENDING / NOT CLEARED'],
    ['NO', 'ID NUMBER', 'FULL NAME', 'TIME IN (UTC+8)', 'TIME OUT (UTC+8)', 'TOTAL MINUTES'],
    ...notCleared.map((s, idx) => [idx + 1, s.student_id, s.full_name, s.time_in, s.time_out, s.minutes])
  ];

  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'LCO Clearance');
  XLSX.writeFile(wb, `LCO_Clearance_${evt.event_id}.xlsx`);
}

// Boot
checkSession();