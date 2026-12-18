import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs/promises';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import twilio from 'twilio';
import path from 'path';
import { fileURLToPath } from 'url';

// Load environment variables. In production we avoid overriding existing
// platform-provided env vars (e.g., Render) so they aren't replaced by
// a checked-in .env file.
if (process.env.NODE_ENV === 'production') {
  dotenv.config();
} else {
  dotenv.config({ override: true });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5000;

const {
  SMTP_USER,
  SMTP_FROM_NAME = 'SafePass Navigator',
  BREVO_API_KEY,
  FRONTEND_URL = 'http://localhost:5173',
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_PHONE_NUMBER
} = process.env;

const twilioClient = (TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN)
  ? twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
  : null;

const normalizeOrigin = (value = '') => value.trim().replace(/\/+$/, '').toLowerCase();

const allowedOrigins = (process.env.CORS_ORIGINS || FRONTEND_URL || '')
  .split(',')
  .map(normalizeOrigin)
  .filter(Boolean);

// Debug: print allowed origins on startup to help diagnose CORS issues in production
console.log('CORS allowedOrigins:', allowedOrigins);

const allowAllOrigins = allowedOrigins.includes('*');
if (allowAllOrigins) console.log('CORS: wildcard "*" detected — allowing all origins');

const corsOptions = {
  origin: allowAllOrigins
    ? true
    : (origin, callback) => {
        if (!origin) return callback(null, true);

        const incomingOrigin = normalizeOrigin(origin);
        if (allowedOrigins.includes(incomingOrigin)) {
          return callback(null, true);
        }

        console.error('Blocked by CORS:', origin);
        return callback(new Error('Not allowed by CORS'));
      },
  credentials: true
};

app.use(cors(corsOptions));
// Use regex instead of '*' string to avoid path-to-regexp wildcard crash on newer router stack.
app.options(/.*/, cors(corsOptions));

app.use(express.json());

// MongoDB Schema
const UserSchema = new mongoose.Schema({
  fullName: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  emailVerified: { type: Boolean, default: true },
  emergencyEmail: { type: String },
  emergencyContacts: [{
    _id: { type: mongoose.Schema.Types.ObjectId, auto: true },
    name: String,
    phone: String,
    relationship: String
  }],
  createdAt: { type: Date, default: Date.now }
});

const PendingSignupSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true },
  otp: { type: String, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } }
});

const PendingContactOTPSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  otp: { type: String, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } }
});

const ActiveJourneySchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  journeyId: { type: String, index: true },
  source: { lat: Number, lng: Number },
  destination: { lat: Number, lng: Number },
  transportMode: { type: String, default: 'car' },
  checkpoints: [{
    id: String,
    lat: Number,
    lng: Number,
    name: String,
    deadline: Date,
    reached: Boolean,
    reachedAt: Date
  }],
  currentCheckpointIndex: { type: Number, default: 0 },
  missedCheckpoints: { type: Number, default: 0 },
  alertTriggered: { type: Boolean, default: false },
  lastKnownPosition: { lat: Number, lng: Number },
  lastPositionUpdate: Date,
  startedAt: Date,
  active: { type: Boolean, default: true },
  endedAt: Date,

  // --- Phase 1: server-owned escalation state ---
  alertState: {
    type: String,
    enum: ['ACTIVE', 'LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'COMPLETED', 'ENDED'],
    default: 'ACTIVE'
  },
  level1StartedAt: Date,
  level2StartedAt: Date,
  level3TriggeredAt: Date,
  acknowledgedAt: Date,
  lastEscalationCheckpointId: String,
  trackingToken: String,

  createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', UserSchema);
const PendingSignup = mongoose.model('PendingSignup', PendingSignupSchema);
const PendingContactOTP = mongoose.model('PendingContactOTP', PendingContactOTPSchema);
const ActiveJourney = mongoose.model('ActiveJourney', ActiveJourneySchema);

const generateOtp = () => crypto.randomInt(100000, 1000000).toString();

const isValidEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

const sanitizeContacts = (contacts) => {
  if (!Array.isArray(contacts)) return [];
  return contacts
    .map((contact) => ({
      name: String(contact?.name || '').trim(),
      phone: String(contact?.phone || '').trim(),
      relationship: String(contact?.relationship || '').trim()
    }))
    .filter((contact) => contact.name && contact.phone);
};

const cleanupInvalidEmergencyContacts = async () => {
  const users = await User.find({ 'emergencyContacts.0': { $exists: true } }).select('_id emergencyContacts');
  let usersUpdated = 0;
  let contactsRemoved = 0;

  for (const user of users) {
    const original = Array.isArray(user.emergencyContacts) ? user.emergencyContacts : [];
    const cleaned = original
      .map((contact) => ({
        name: String(contact?.name || '').trim(),
        phone: String(contact?.phone || '').trim(),
        relationship: String(contact?.relationship || '').trim()
      }))
      .filter((contact) => contact.name && contact.phone);

    if (cleaned.length !== original.length) {
      contactsRemoved += (original.length - cleaned.length);
      user.emergencyContacts = cleaned;
      await user.save();
      usersUpdated += 1;
    }
  }

  if (usersUpdated > 0) {
    console.log(`[Cleanup] Removed ${contactsRemoved} invalid emergency contacts across ${usersUpdated} user(s)`);
  }
};

// --- Phase 1 helpers ---
const L1_GRACE_MS = 60 * 1000;   // Level 1 -> Level 2
const L2_GRACE_MS = 120 * 1000;  // Level 2 -> Level 3
const ACK_EXTEND_MS = 5 * 60 * 1000; // "I'm Safe" extends current checkpoint by 5 min
const GEO_FENCE_METERS = 50;

const distanceMeters = (a, b) => {
  if (!a || !b) return Infinity;
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const sendEmail = async ({ to, subject, html }) => {
  if (!BREVO_API_KEY || !SMTP_USER) {
    throw new Error('Email is not configured. Set BREVO_API_KEY and SMTP_USER in backend .env.');
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': BREVO_API_KEY
    },
    body: JSON.stringify({
      sender: { name: SMTP_FROM_NAME, email: SMTP_USER },
      to: [{ email: to }],
      subject,
      htmlContent: html
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo API error ${res.status}: ${errText}`);
  }
  return 'brevo';
};

const sendSMS = async (phoneNumber, message) => {
  if (!twilioClient || !TWILIO_PHONE_NUMBER) {
    console.log(`[SMS] Would send to ${phoneNumber}: ${message}`);
    return;
  }

  try {
    await twilioClient.messages.create({
      body: message,
      from: TWILIO_PHONE_NUMBER,
      to: phoneNumber
    });
    console.log(`SMS sent to ${phoneNumber}`);
  } catch (err) {
    console.error(`Failed to send SMS: ${err.message}`);
  }
};

const notifyEmergencyContacts = async (user, subject, html, smsText) => {
  // Email to emergencyEmail
  if (user.emergencyEmail) {
    try {
      await sendEmail({ to: user.emergencyEmail, subject, html });
    } catch (e) {
      console.error(`[Alert] email to emergencyEmail failed: ${e.message}`);
    }
  }
  // SMS to each emergency contact phone (Option B)
  const contacts = Array.isArray(user.emergencyContacts) ? user.emergencyContacts : [];
  for (const c of contacts) {
    if (!c?.phone) continue;
    try {
      await sendSMS(c.phone, smsText);
    } catch (e) {
      console.error(`[Alert] SMS to ${c.phone} failed: ${e.message}`);
    }
  }
};
// Brevo HTTPS API email sender (works on Render free plan — no SMTP ports needed)


const sendEmailOtp = async (userEmail, otp) => {
  const messageHtml = `
      <div style="font-family: Arial, sans-serif; padding: 20px; text-align: center; background-color: #f9f9f9;">
        <h2 style="color: #333;">Welcome to our App!</h2>
        <p style="font-size: 16px; color: #555;">Please enter the following code to verify your email address:</p>
        <div style="margin: 20px auto; padding: 15px; background-color: #007bff; color: white; font-size: 24px; font-weight: bold; border-radius: 5px; width: fit-content; letter-spacing: 2px;">
          ${otp}
        </div>
        <p style="font-size: 12px; color: #999;">This code will expire in 10 minutes.</p>
      </div>
    `;

  await sendEmail({
    to: userEmail,
    subject: 'Verify your Registration',
    html: messageHtml
  });
  return 'brevo';
};

const sendContactOTPEmail = async (userEmail, otp) => {
  const messageHtml = `
    <div style="font-family: Arial, sans-serif; padding: 20px; text-align: center; background-color: #f9f9f9;">
      <h2 style="color: #333;">Update Emergency Contacts</h2>
      <p style="font-size: 16px; color: #555;">Please enter this OTP to update your emergency contacts:</p>
      <div style="margin: 20px auto; padding: 15px; background-color: #ef4444; color: white; font-size: 24px; font-weight: bold; border-radius: 5px; width: fit-content; letter-spacing: 2px;">
        ${otp}
      </div>
      <p style="font-size: 12px; color: #999;">This code will expire in 10 minutes.</p>
    </div>
  `;

  await sendEmail({
    to: userEmail,
    subject: 'Update Emergency Contacts - OTP',
    html: messageHtml
  });
};



const loadGeoJsonFile = async (fileName) => {
  try {
    const filePath = path.join(__dirname, fileName);
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.type === 'FeatureCollection' && Array.isArray(parsed.features)) {
      return parsed.features;
    }
    return [];
  } catch (err) {
    console.warn(`[GeoJSON] Skipping ${fileName}: ${err.message}`);
    return [];
  }
};

const loadBlackspotFeatures = async () => {
  const files = ['blackspots1.geojson', 'blackspots2.geojson'];
  const featureGroups = await Promise.all(files.map((file) => loadGeoJsonFile(file)));
  return featureGroups.flat();
};

const blackspotFeaturesPromise = loadBlackspotFeatures();

app.get('/api/blackspots', async (req, res) => {
  try {
    const features = await blackspotFeaturesPromise;
    res.json({
      type: 'FeatureCollection',
      features
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Connect to MongoDB
mongoose.connect(process.env.MONGO_URI)
  .then(async () => {
    await User.syncIndexes();
    await PendingSignup.syncIndexes();
    await cleanupInvalidEmergencyContacts();
    console.log('Successfully connected to MongoDB!');
  })
  .catch((err) => console.error('Error connecting to MongoDB:', err));

// Auth Routes
app.post('/api/register', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!email || !isValidEmail(email)) {
    return res.status(400).json({ message: 'Invalid email address' });
  }

  try {
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: 'User already exists with this email' });
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await PendingSignup.findOneAndUpdate(
      { email },
      { otp, expiresAt },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    await sendEmailOtp(email, otp);
    return res.json({ message: `OTP sent to ${email}` });
  } catch (err) {
    return res.status(500).json({
      message: err?.message || 'Failed to send OTP via email provider'
    });
  }
});

app.post('/api/verify', async (req, res) => {
  const { fullName, email, password, otp } = req.body;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const cleanFullName = String(fullName || '').trim();
  const cleanPassword = String(password || '');
  const cleanOtp = String(otp || '').trim();

  if (!cleanFullName || !normalizedEmail || !cleanPassword || cleanPassword.length < 6) {
    return res.status(400).json({ message: 'Please provide full name, email, and a password with at least 6 characters' });
  }

  if (!isValidEmail(normalizedEmail)) {
    return res.status(400).json({ message: 'Invalid email address' });
  }

  try {
    const otpRecord = await PendingSignup.findOne({
      email: normalizedEmail,
      otp: cleanOtp,
      expiresAt: { $gt: new Date() }
    });

    if (!otpRecord) {
      return res.status(400).json({ message: 'Invalid or expired OTP' });
    }
  } catch (err) {
    return res.status(400).json({ message: err?.message || 'OTP verification failed' });
  }

  try {
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      return res.status(400).json({ message: 'User already exists' });
    }

    // Hash password with bcryptjs
    const hashedPassword = await bcrypt.hash(cleanPassword, 10);

    const user = new User({
      fullName: cleanFullName,
      email: normalizedEmail,
      password: hashedPassword,
      emailVerified: true,
      emergencyContacts: []
    });
    await user.save();
    await PendingSignup.deleteMany({ email: normalizedEmail });

    const { password: _, ...userData } = user.toObject();
    res.status(201).json(userData);
  } catch (err) {
    res.status(400).json({ message: err.message.includes('duplicate') ? 'User already exists' : err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const normalizedEmail = String(email || '').trim().toLowerCase();

  try {
    const user = await User.findOne({ email: normalizedEmail });
    if (!user) return res.status(401).json({ message: 'Invalid credentials' });

    // Compare plaintext password with hashed password using bcryptjs
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) return res.status(401).json({ message: 'Invalid credentials' });

    const { password: _, ...userData } = user.toObject();
    res.json(userData);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Emergency Contact Routes
app.post('/api/user/:userId/contacts', async (req, res) => {
  const { userId } = req.params;
  const contact = req.body;
  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const [nextContact] = sanitizeContacts([contact]);
    if (!nextContact) {
      return res.status(400).json({ message: 'Contact name and phone are required' });
    }

    user.emergencyContacts.push(nextContact);
    await user.save();
    res.json(user.emergencyContacts);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.delete('/api/user/:userId/contacts/:contactId', async (req, res) => {
  const { userId, contactId } = req.params;
  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.emergencyContacts = user.emergencyContacts.filter(c => c._id.toString() !== contactId);
    await user.save();
    res.json(user.emergencyContacts);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// OTP for Emergency Contact Updates
app.post('/api/user/:userId/contacts/otp/send', async (req, res) => {
  const { userId } = req.params;
  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await PendingContactOTP.findOneAndUpdate(
      { userId },
      { otp, expiresAt },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    console.log(`🔐 [CONTACT OTP GENERATED] User: ${user.email} | OTP Code: ${otp}`);

    try {
      await sendContactOTPEmail(user.email, otp);
      return res.json({ message: 'OTP sent to your primary account email' });
    } catch (emailErr) {
      console.warn(`⚠️ [OTP Fallback Mode] Email error (${emailErr.message}). Code logged to server console: ${otp}`);
      // In development/cloud fallback mode, return 200 so the frontend popup opens smoothly!
      return res.json({
        message: `OTP generated. (Email delivery failed — Code: ${otp})`,
        devOtp: otp
      });
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Verify OTP and Update Emergency Contacts
app.post('/api/user/:userId/contacts/otp/verify', async (req, res) => {
  const { userId } = req.params;
  const { otp, contacts, emergencyEmail } = req.body;

  try {
    const otpRecord = await PendingContactOTP.findOne({
      userId,
      otp: String(otp).trim(),
      expiresAt: { $gt: new Date() }
    });

    if (!otpRecord) {
      return res.status(400).json({ message: 'Invalid or expired OTP' });
    }

    const nextContacts = sanitizeContacts(contacts);
    if (nextContacts.length < 1) {
      return res.status(400).json({ message: 'At least one emergency contact is required' });
    }

    const nextEmergencyEmail = String(emergencyEmail || '').trim().toLowerCase();
    if (!nextEmergencyEmail || !isValidEmail(nextEmergencyEmail)) {
      return res.status(400).json({ message: 'A valid emergency email is required' });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.emergencyContacts = nextContacts;
    user.emergencyEmail = nextEmergencyEmail;
    await user.save();
    await PendingContactOTP.deleteOne({ _id: otpRecord._id });

    res.json({
      message: 'Emergency contacts updated successfully',
      emergencyContacts: user.emergencyContacts,
      emergencyEmail: user.emergencyEmail
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Journey Tracking & Escalation Endpoints
app.post('/api/journey/start', async (req, res) => {
  const { userId, journeyId, source, destination, checkpoints, transportMode } = req.body;
  try {
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    if (!user.emergencyContacts || user.emergencyContacts.length === 0) {
      return res.status(400).json({ message: 'At least one emergency contact is required to start a journey' });
    }

    const journey = new ActiveJourney({
      userId,
      journeyId,
      source,
      destination,
      transportMode: transportMode || 'car',
      checkpoints,
      currentCheckpointIndex: 0,
      startedAt: new Date(),
      active: true,
      alertState: 'ACTIVE'
    });
    await journey.save();
    res.json(journey);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/journey/update-position', async (req, res) => {
  const { userId, journeyId, position } = req.body;
  try {
    const journey = await ActiveJourney.findOne({ userId, journeyId, active: true });
    if (!journey) return res.status(404).json({ message: 'Journey not found' });

    journey.lastKnownPosition = position;
    journey.lastPositionUpdate = new Date();

    // Server-side geofence: advance checkpoint if within 50m
    const cp = journey.checkpoints[journey.currentCheckpointIndex];
    if (cp && !cp.reached && position) {
      const dist = distanceMeters(position, { lat: cp.lat, lng: cp.lng });
      if (dist < GEO_FENCE_METERS) {
        cp.reached = true;
        cp.reachedAt = new Date();
        const nextIdx = journey.checkpoints.findIndex(c => !c.reached);
        journey.currentCheckpointIndex = nextIdx === -1 ? journey.checkpoints.length : nextIdx;
        // If all reached -> complete
        if (nextIdx === -1) {
          journey.active = false;
          journey.alertState = 'COMPLETED';
          journey.endedAt = new Date();
        }
      }
    }

    await journey.save();
    res.json({
      message: 'Position updated',
      currentCheckpointIndex: journey.currentCheckpointIndex,
      alertState: journey.alertState
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Level 2 Alert: Send live tracking URL
app.post('/api/journey/alert/level2', async (req, res) => {
  const { userId, journeyId, checkpoint } = req.body;
  try {
    const user = await User.findById(userId);
    const journey = await ActiveJourney.findOne({ userId, journeyId });
    if (!user || !journey) return res.status(404).json({ message: 'User or journey not found' });

    const trackingToken = crypto.randomBytes(16).toString('hex');
    const trackingUrl = `${FRONTEND_URL}/track?token=${trackingToken}`;

    const message = `ALERT: ${user.fullName} missed checkpoint "${checkpoint.name}" at ${new Date(checkpoint.deadline).toLocaleTimeString()}. Live location: ${trackingUrl}`;

    // Email-only alert mode configured for this project.
    if (user.emergencyEmail) {
      await sendEmail({
        to: user.emergencyEmail,
        subject: 'SAFETY ALERT: Missed Checkpoint',
        html: `<p>${message}</p><p><a href="${trackingUrl}">View Live Location</a></p>`
      });
    }

    journey.missedCheckpoints = (journey.missedCheckpoints || 0) + 1;
    await journey.save();

    res.json({ message: 'Level 2 alert triggered', trackingUrl });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Level 3 Alert: SOS
app.post('/api/journey/alert/level3', async (req, res) => {
  const { userId, journeyId, checkpoint } = req.body;
  try {
    const user = await User.findById(userId);
    const journey = await ActiveJourney.findOne({ userId, journeyId });
    if (!user || !journey) return res.status(404).json({ message: 'User or journey not found' });

    const sosMessage = `🚨 SOS ALERT 🚨\n${user.fullName} is unresponsive and off-track!\nLast known location: ${journey.lastKnownPosition?.lat}, ${journey.lastKnownPosition?.lng}\nDestination: ${journey.destination?.name || 'Unknown'}\nMissed checkpoints: ${journey.missedCheckpoints || 0}`;

    // Email-only alert mode configured for this project.
    if (user.emergencyEmail) {
      await sendEmail({
        to: user.emergencyEmail,
        subject: '🚨 SOS ALERT - User Unresponsive',
        html: `<pre style="white-space: pre-wrap;">${sosMessage}</pre>`
      });
    }

    journey.alertTriggered = true;
    await journey.save();

    res.json({ message: 'Level 3 SOS alert triggered' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/journey/acknowledge', async (req, res) => {
  const { userId, journeyId, checkpointId } = req.body;
  try {
    const journey = await ActiveJourney.findOne({ userId, journeyId, active: true });
    if (!journey) return res.status(404).json({ message: 'Journey not found' });

    journey.acknowledgedAt = new Date();
    // Extend the current checkpoint deadline by 5 minutes
    const cp = journey.checkpoints[journey.currentCheckpointIndex];
    if (cp) {
      cp.deadline = new Date(Date.now() + ACK_EXTEND_MS);
    }
    // De-escalate back to ACTIVE
    journey.alertState = 'ACTIVE';
    journey.level1StartedAt = undefined;
    journey.level2StartedAt = undefined;
    journey.level3TriggeredAt = undefined;
    journey.lastEscalationCheckpointId = undefined;
    await journey.save();

    res.json({
      message: 'Safety confirmed',
      alertState: journey.alertState,
      currentCheckpointIndex: journey.currentCheckpointIndex
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/journey/end', async (req, res) => {
  const { userId, journeyId } = req.body;
  try {
    const journey = await ActiveJourney.findOne({ userId, journeyId, active: true });
    if (!journey) return res.status(404).json({ message: 'Journey not found' });

    journey.active = false;
    journey.alertState = 'ENDED';
    journey.endedAt = new Date();
    await journey.save();
    res.json({ message: 'Journey ended', alertState: 'ENDED' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get('/api/journey/:journeyId/state', async (req, res) => {
  const { journeyId } = req.params;
  const { userId } = req.query;
  try {
    const journey = await ActiveJourney.findOne({ journeyId, ...(userId ? { userId } : {}) });
    if (!journey) return res.status(404).json({ message: 'Journey not found' });

    res.json({
      alertState: journey.alertState,
      active: journey.active,
      currentCheckpointIndex: journey.currentCheckpointIndex,
      checkpoints: journey.checkpoints,
      level1StartedAt: journey.level1StartedAt,
      level2StartedAt: journey.level2StartedAt,
      level3TriggeredAt: journey.level3TriggeredAt,
      acknowledgedAt: journey.acknowledgedAt,
      lastKnownPosition: journey.lastKnownPosition
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// --- Phase 1: server-side escalation scheduler ---
const runEscalationTick = async () => {
  const now = new Date();
  let journeys;
  try {
    journeys = await ActiveJourney.find({ active: true });
  } catch (e) {
    console.error(`[Scheduler] DB query failed: ${e.message}`);
    return;
  }

  for (const journey of journeys) {
    try {
      const cp = journey.checkpoints[journey.currentCheckpointIndex];

      // --- ACTIVE -> LEVEL_1 (checkpoint overdue) ---
      if (journey.alertState === 'ACTIVE') {
        if (cp && !cp.reached && cp.deadline && cp.deadline < now) {
          if (journey.lastEscalationCheckpointId !== cp.id) {
            journey.alertState = 'LEVEL_1';
            journey.level1StartedAt = now;
            journey.lastEscalationCheckpointId = cp.id;
            await journey.save();
            console.log(`[Scheduler] ${journey.journeyId} -> LEVEL_1 (missed ${cp.name})`);
          }
        }
      }

      // --- LEVEL_1 -> LEVEL_2 (after 60s grace) ---
      else if (journey.alertState === 'LEVEL_1') {
        if (journey.level1StartedAt && now - journey.level1StartedAt > L1_GRACE_MS) {
          journey.alertState = 'LEVEL_2';
          journey.level2StartedAt = now;
          journey.missedCheckpoints = (journey.missedCheckpoints || 0) + 1;

          // Token + live tracking URL
          const token = crypto.randomBytes(16).toString('hex');
          journey.trackingToken = token;
          await journey.save();

          const user = await User.findById(journey.userId);
          if (user) {
            const trackingUrl = `${FRONTEND_URL}/track?token=${token}`;
            const missedName = cp?.name || 'checkpoint';
            await notifyEmergencyContacts(
              user,
              'SAFETY ALERT: Missed Checkpoint',
              `<p>ALERT: ${user.fullName} missed checkpoint "${missedName}". Live location: <a href="${trackingUrl}">${trackingUrl}</a></p>`,
              `SAFETY ALERT: ${user.fullName} missed checkpoint "${missedName}". Live location: ${trackingUrl}`
            );
            console.log(`[Scheduler] ${journey.journeyId} -> LEVEL_2 (notified)`);
          }
        }
      }

      // --- LEVEL_2 -> LEVEL_3 (SOS after 120s) ---
      else if (journey.alertState === 'LEVEL_2') {
        if (journey.level2StartedAt && now - journey.level2StartedAt > L2_GRACE_MS) {
          journey.alertState = 'LEVEL_3';
          journey.level3TriggeredAt = now;
          journey.alertTriggered = true;
          await journey.save();

          const user = await User.findById(journey.userId);
          if (user) {
            const loc = journey.lastKnownPosition;
            const sosText = `SOS ALERT: ${user.fullName} is unresponsive and off-track! Last known: ${loc?.lat ?? 'unknown'}, ${loc?.lng ?? 'unknown'}. Missed checkpoints: ${journey.missedCheckpoints || 0}.`;
            await notifyEmergencyContacts(
              user,
              '🚨 SOS ALERT - User Unresponsive',
              `<pre style="white-space: pre-wrap;">${sosText}</pre>`,
              sosText
            );
            console.log(`[Scheduler] ${journey.journeyId} -> LEVEL_3 (SOS)`);
          }
        }
      }
    } catch (e) {
      console.error(`[Scheduler] journey ${journey.journeyId} error: ${e.message}`);
    }
  }
};

// Run every 10s (recommended)
setInterval(() => {
  runEscalationTick().catch((e) => console.error(`[Scheduler] tick error: ${e.message}`));
}, 10 * 1000);

// Serve static frontend build files if available
const frontendDistPath = path.join(__dirname, '../frontend/dist');
app.use(express.static(frontendDistPath));

// Fallback for Single Page Application (SPA) routing (prevents "Cannot GET /settings")
app.get(/.*/, (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(frontendDistPath, 'index.html'), (err) => {
    if (err) next();
  });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});