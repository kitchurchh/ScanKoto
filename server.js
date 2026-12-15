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

// --- AUTH: SIGN IN, CREATE ACCOUNT & MANDATORY TOTP 2FA ---
app.post('/api/auth/signin', async (req, res) => {
  const { email, password } = req.body;
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) return res.status(400).json({ error: error.message });

  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
  await userClient.auth.setSession({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token
  });

  const { data: factorsData } = await userClient.auth.mfa.listFactors();
  const verifiedTotp = (factorsData?.totp || []).find(f => f.status === 'verified');

  res.json({
    user: data.user,
    session: data.session,
    requiresMfaVerify: Boolean(verifiedTotp),
    factorId: verifiedTotp ? verifiedTotp.id : null
  });
});

app.post('/api/auth/signup', async (req, res) => {
  const { email, password } = req.body;
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ user: data.user, session: data.session });
});

app.post('/api/auth/mfa/enroll', async (req, res) => {
  const { access_token, refresh_token } = req.body;
  if (!access_token) return res.status(400).json({ error: 'Missing session token' });

  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
  await userClient.auth.setSession({ access_token, refresh_token });

  // Clean up any stale unverified TOTP factors so enrollment never conflicts
  const { data: existingFactors } = await userClient.auth.mfa.listFactors();
  const unverified = (existingFactors?.all || existingFactors?.totp || []).filter(
    f => f.status === 'unverified'
  );
  for (const factor of unverified) {
    await userClient.auth.mfa.unenroll({ factorId: factor.id });
  }

  const { data, error } = await userClient.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName: `SCANKOTO-${Date.now()}`
  });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ factorId: data.id, qr_code: data.totp.qr_code, secret: data.totp.secret });
});

app.post('/api/auth/mfa/verify', async (req, res) => {
  const { access_token, refresh_token, factorId, code } = req.body;
  const userClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
  await userClient.auth.setSession({ access_token, refresh_token });

  const { data: challenge, error: challErr } = await userClient.auth.mfa.challenge({ factorId });
  if (challErr) return res.status(400).json({ error: challErr.message });

  const { data, error } = await userClient.auth.mfa.verify({
    factorId,
    challengeId: challenge.id,
    code
  });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true, data });
});

// --- EVENTS & ROSTER ---
app.get('/api/events', async (req, res) => {
  const { data, error } = await supabase
    .from('events')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.get('/api/roster/:event_id', async (req, res) => {
  const { data, error } = await supabase
    .from('event_roster')
    .select('*')
    .eq('event_id', req.params.event_id);
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.post('/api/events', async (req, res) => {
  const { event_id, event_name, description, event_date, min_duration_minutes, roster } = req.body;

  const payload = { event_id, event_name, min_duration_minutes, is_locked: false };
  if (description) payload.description = description;
  if (event_date) payload.event_date = event_date;

  let { error: eventErr } = await supabase.from('events').insert([payload]);
  if (eventErr && (description || event_date)) {
    const retry = await supabase
      .from('events')
      .insert([{ event_id, event_name, min_duration_minutes, is_locked: false }]);
    eventErr = retry.error;
  }
  if (eventErr) return res.status(400).json({ error: eventErr.message });

  if (roster && roster.length > 0) {
    const rows = roster.map(r => ({ ...r, event_id }));
    const { error: rosterErr } = await supabase.from('event_roster').insert(rows);
    if (rosterErr) return res.status(400).json({ error: rosterErr.message });
  }
  res.json({ success: true, event_id });
});

app.patch('/api/events/:event_id/lock', async (req, res) => {
  const { is_locked } = req.body;
  const { error } = await supabase
    .from('events')
    .update({ is_locked })
    .eq('event_id', req.params.event_id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true, is_locked });
});

// --- SCANNING, ANOMALY LOGGING & OVERNIGHT PAIRING GUARD ---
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
      action: 'SESSION LOCKED',
      tone: 'warn',
      student_id,
      studentName: student ? student.full_name : 'Unknown',
      status: 'Event & Scanner Link Locked by Organizer'
    });
  }

  if (!student) {
    await supabase.from('anomalies').insert([{
      event_id,
      student_id,
      scanned_at: scanTime.toISOString(),
      reason: 'Not on Event Masterlist'
    }]);
  }

  const studentName = student ? student.full_name : 'Unregistered Student (Anomaly)';

  if (!existing) {
    const status = student ? 'Checked-In' : 'Anomaly / Not on Masterlist';
    const { error } = await supabase.from('attendance_logs').insert([{
      event_id,
      student_id,
      check_in_time: scanTime.toISOString(),
      duration_minutes: 0,
      status
    }]);
    if (error) return res.status(400).json({ error: error.message });

    return res.json({
      action: 'CHECK-IN',
      tone: student ? 'ok' : 'warn',
      student_id,
      studentName,
      status,
      time: scanTime.toLocaleTimeString()
    });
  }

  if (!existing.check_out_time) {
    const checkIn = new Date(existing.check_in_time);
    const sameDay = checkIn.toDateString() === scanTime.toDateString();

    if (!sameDay) {
      await supabase
        .from('attendance_logs')
        .update({ status: 'Incomplete / No Check-Out (Overnight Void)' })
        .eq('record_id', existing.record_id);

      return res.json({
        action: 'VOIDED (OVERNIGHT)',
        tone: 'warn',
        student_id,
        studentName,
        status: 'Unclosed prior-day check-in voided'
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
      .update({ check_out_time: scanTime.toISOString(), duration_minutes: mins, status })
      .eq('record_id', existing.record_id);
    if (error) return res.status(400).json({ error: error.message });

    return res.json({
      action: 'CHECK-OUT',
      tone: isValid && student ? 'ok' : 'warn',
      student_id,
      studentName,
      status,
      minutes: mins,
      required: reqMins,
      time: scanTime.toLocaleTimeString()
    });
  }

  return res.json({
    action: 'ALREADY COMPLETED',
    tone: 'ok',
    student_id,
    studentName,
    status: existing.status
  });
});

app.patch('/api/logs/:record_id/override', async (req, res) => {
  const { status, override_reason } = req.body;
  const { error } = await supabase
    .from('attendance_logs')
    .update({ status, override_reason })
    .eq('record_id', req.params.record_id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true });
});

app.get('/api/logs/:event_id', async (req, res) => {
  const { data, error } = await supabase
    .from('attendance_logs')
    .select('*')
    .eq('event_id', req.params.event_id)
    .order('check_in_time', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

app.get('/api/anomalies/:event_id', async (req, res) => {
  const { data, error } = await supabase
    .from('anomalies')
    .select('*')
    .eq('event_id', req.params.event_id)
    .order('scanned_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));