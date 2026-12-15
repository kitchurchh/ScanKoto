require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

// 1. Get all events
app.get('/api/events', async (req, res) => {
  const { data, error } = await supabase
    .from('events')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// 2. Get roster for an event (for fuzzy search & export full names)
app.get('/api/roster/:event_id', async (req, res) => {
  const { data, error } = await supabase
    .from('event_roster')
    .select('*')
    .eq('event_id', req.params.event_id);
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// 3. Create event + upload CSV roster
app.post('/api/events', async (req, res) => {
  const { event_id, event_name, min_duration_minutes, roster } = req.body;

  const { error: eventErr } = await supabase
    .from('events')
    .insert([{ event_id, event_name, min_duration_minutes, is_locked: false }]);
  if (eventErr) return res.status(400).json({ error: eventErr.message });

  if (roster && roster.length > 0) {
    const rows = roster.map(r => ({ ...r, event_id }));
    const { error: rosterErr } = await supabase.from('event_roster').insert(rows);
    if (rosterErr) return res.status(400).json({ error: rosterErr.message });
  }

  res.json({ success: true, event_id });
});

// 4. FR-04: Toggle Event Lock / Archive (BR-01)
app.patch('/api/events/:event_id/lock', async (req, res) => {
  const { is_locked } = req.body;
  const { error } = await supabase
    .from('events')
    .update({ is_locked })
    .eq('event_id', req.params.event_id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true, is_locked });
});

// 5. FR-01 / FR-03 / FR-04: Scan Processing (supports offline queued timestamps)
app.post('/api/scan', async (req, res) => {
  const { event_id, student_id, scanned_at } = req.body;
  const scanTime = scanned_at ? new Date(scanned_at) : new Date();

  const [{ data: event }, { data: student }, { data: existing }] = await Promise.all([
    supabase.from('events').select('*').eq('event_id', event_id).single(),
    supabase.from('event_roster').select('*').eq('event_id', event_id).eq('student_id', student_id).maybeSingle(),
    supabase.from('attendance_logs').select('*').eq('event_id', event_id).eq('student_id', student_id).maybeSingle()
  ]);

  if (!event) return res.status(404).json({ error: 'Event not found' });
  if (event.is_locked) {
    return res.status(403).json({
      action: 'LOCKED',
      student_id,
      studentName: student ? student.full_name : 'Unknown',
      status: 'Event Locked / Archived'
    });
  }

  const studentName = student ? student.full_name : 'Unknown Student (Anomaly)';

  // First Scan -> CHECK-IN
  if (!existing) {
    const status = student ? 'Checked-In' : 'Anomaly / Not on Masterlist';
    const { error } = await supabase.from('attendance_logs').insert([{
      event_id,
      student_id,
      check_in_time: scanTime.toISOString(),
      status
    }]);
    if (error) return res.status(400).json({ error: error.message });

    return res.json({
      action: 'CHECK-IN',
      student_id,
      studentName,
      status,
      time: scanTime.toLocaleTimeString()
    });
  }

  // Second Scan -> CHECK-OUT (with same-day pairing guard)
  if (!existing.check_out_time) {
    const checkIn = new Date(existing.check_in_time);
    const sameDay = checkIn.toDateString() === scanTime.toDateString();
    if (!sameDay) {
      return res.json({
        action: 'DATE-MISMATCH',
        student_id,
        studentName,
        status: 'Same-Day Pairing Guard Triggered'
      });
    }

    const mins = Math.max(0, Math.floor((scanTime - checkIn) / 60000));
    const reqMins = event.min_duration_minutes || 0;
    const isValid = mins >= reqMins;
    const status = !student
      ? 'Anomaly / Checked-Out'
      : isValid
      ? 'Completed / Valid'
      : 'Incomplete / Invalid';

    const { error } = await supabase
      .from('attendance_logs')
      .update({ check_out_time: scanTime.toISOString(), status })
      .eq('record_id', existing.record_id);
    if (error) return res.status(400).json({ error: error.message });

    return res.json({
      action: 'CHECK-OUT',
      student_id,
      studentName,
      status,
      minutes: mins,
      required: reqMins,
      time: scanTime.toLocaleTimeString()
    });
  }

  return res.json({
    action: 'COMPLETED',
    student_id,
    studentName,
    status: existing.status
  });
});

// 6. FR-04: Officer Audit Override (BR-06)
app.patch('/api/logs/:record_id/override', async (req, res) => {
  const { status, override_reason } = req.body;
  const { error } = await supabase
    .from('attendance_logs')
    .update({ status, override_reason })
    .eq('record_id', req.params.record_id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true });
});

// 7. Get attendance logs
app.get('/api/logs/:event_id', async (req, res) => {
  const { data, error } = await supabase
    .from('attendance_logs')
    .select('*')
    .eq('event_id', req.params.event_id)
    .order('check_in_time', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));