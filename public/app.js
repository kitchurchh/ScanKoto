let qrScanner = null;
let currentLogs = [];
let cooldown = {};

// Tab Switching
function switchTab(tab) {
  ['dashboard', 'create', 'scanner'].forEach(t => {
    document.getElementById(`tab-${t}`).classList.add('hidden');
    document.getElementById(`btn-${t}`).classList.remove('active');
  });
  document.getElementById(`tab-${tab}`).classList.remove('hidden');
  document.getElementById(`btn-${tab}`).classList.add('active');

  if (tab !== 'scanner') stopScanner();
  if (tab === 'dashboard') loadLogs();
}

// 1. Load Events gikan sa Node.js -> Supabase
async function loadEvents() {
  const res = await fetch('/api/events');
  const events = await res.json();
  const select = document.getElementById('event-select');
  select.innerHTML = events.length
    ? events.map(e => `<option value="${e.event_id}">${e.event_name}</option>`).join('')
    : '<option value="">No Events Found</option>';
  loadLogs();
}

// 2. Create Event + Parse CSV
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
    alert('Event successfully saved to Supabase!');
    e.target.reset();
    await loadEvents();
    switchTab('dashboard');
  } else {
    alert('Error saving event.');
  }
}

// 3. Load Attendance Logs
async function loadLogs() {
  const eventId = document.getElementById('event-select').value;
  const tbody = document.getElementById('logs-table');
  if (!eventId) {
    tbody.innerHTML = '<tr><td colspan="4">Create an event first.</td></tr>';
    return;
  }

  const res = await fetch(`/api/logs/${eventId}`);
  currentLogs = await res.json();

  tbody.innerHTML = currentLogs.length
    ? currentLogs.map(log => `
      <tr>
        <td><strong>${log.student_id}</strong></td>
        <td>${new Date(log.check_in_time).toLocaleTimeString()}</td>
        <td>${log.check_out_time ? new Date(log.check_out_time).toLocaleTimeString() : '—'}</td>
        <td>${log.status}</td>
      </tr>
    `).join('')
    : '<tr><td colspan="4">No scans yet.</td></tr>';
}

// 4. Scan Processing (Camera & Manual)
async function submitScan(studentId) {
  const eventId = document.getElementById('event-select').value;
  if (!eventId) return alert('Paghimo una og event!');

  const now = Date.now();
  if (cooldown[studentId] && now - cooldown[studentId] < 10000) return; // 10s cooldown
  cooldown[studentId] = now;

  const res = await fetch('/api/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_id: eventId, student_id: studentId.trim() })
  });
  const data = await res.json();

  const box = document.getElementById('scan-result');
  box.classList.remove('hidden');
  box.innerHTML = `
    <strong>${data.action}</strong><br/>
    ID: ${data.student_id} (${data.studentName})<br/>
    Status: ${data.status}
  `;
}

function handleManualInput(e) {
  e.preventDefault();
  const input = document.getElementById('manual-id');
  submitScan(input.value);
  input.value = '';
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

// 5. Export Excel (.xlsx)
function exportToExcel() {
  if (!currentLogs.length) return alert('No logs to export.');
  const rows = currentLogs.map(l => ({
    'Student ID': l.student_id,
    'Time In': new Date(l.check_in_time).toLocaleString(),
    'Time Out': l.check_out_time ? new Date(l.check_out_time).toLocaleString() : 'Pending',
    'Status': l.status
  }));
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Attendance');
  XLSX.writeFile(wb, 'SCANKOTO_Report.xlsx');
}

// Initial load
loadEvents();