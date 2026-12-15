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

// 1. Kuhaon tanan events
app.get('/api/events', async (req, res) => {
  const { data, error } = await supabase
    .from('events')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// 2. Maghimo og bag-ong event + upload sa CSV roster
app.post('/api/events', async (req, res) => {
  const { event_id, event_name, min_duration_minutes, roster } = req.body;

  const { error: eventErr } = await supabase
    .from('events')
    .insert([{ event_id, event_name, min_duration_minutes }]);
  if (eventErr) return res.status(400).json({ error: eventErr.message });

  if (roster && roster.length > 0) {
    const rows = roster.map(r => ({ ...r, event_id }));
    const { error: rosterErr } = await supabase.from('event_roster').insert(rows);
    if (rosterErr) return res.status(400).json({ error: rosterErr.message });
  }

  res.json({ success: true, event_id });
});

// 3. Scan QR / Manual Student ID (Auto Check-In / Check-Out)
app.post('/api/scan', async (req, res) => {
  const { event_id, student_id } = req.body;
  const now = new Date();

  const [{ data: event }, { data: student }, { data: existing }] = await Promise.all([
    supabase.from('events').select('*').eq('event_id', event_id).single(),
    supabase.from('event_roster').select('*').eq('event_id', event_id).eq('student_id', student_id).maybeSingle(),
    supabase.from('attendance_logs').select('*').eq('event_id', event_id).eq('student_id', student_id).maybeSingle()
  ]);

  const studentName = student ? student.full_name : 'Unknown Student (Anomaly)';

  // Kung wala pay record -> CHECK-IN
  if (!existing) {
    const status = student ? 'Checked-In' : 'Anomaly / Not on Masterlist';
    const { error } = await supabase.from('attendance_logs').insert([{
      event_id,
      student_id,
      check_in_time: now.toISOString(),
      status
    }]);
    if (error) return res.status(400).json({ error: error.message });

    return res.json({
      action: 'CHECK-IN',
      student_id,
      studentName,
      status,
      time: now.toLocaleTimeString()
    });
  }

  // Kung naa nay Check-In pero wala pay Check-Out -> CHECK-OUT
  if (!existing.check_out_time) {
    const checkIn = new Date(existing.check_in_time);
    const mins = Math.floor((now - checkIn) / 60000);
    const reqMins = event?.min_duration_minutes || 0;
    const isValid = mins >= reqMins;
    const status = !student
      ? 'Anomaly / Checked-Out'
      : isValid
      ? 'Completed / Valid'
      : 'Incomplete / Invalid';

    const { error } = await supabase
      .from('attendance_logs')
      .update({ check_out_time: now.toISOString(), status })
      .eq('record_id', existing.record_id);
    if (error) return res.status(400).json({ error: error.message });

    return res.json({
      action: 'CHECK-OUT',
      student_id,
      studentName,
      status,
      minutes: mins,
      required: reqMins,
      time: now.toLocaleTimeString()
    });
  }

  // Kung nahuman na ang Check-In ug Check-Out
  return res.json({
    action: 'COMPLETED',
    student_id,
    studentName,
    status: existing.status,
    message: 'Nakumpleto na ang Check-In ug Check-Out.'
  });
});

// 4. Kuhaon ang attendance logs sa usa ka event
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