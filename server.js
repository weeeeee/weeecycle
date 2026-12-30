process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION:', err.message, err.stack);
});
process.on('unhandledRejection', (reason) => {
    console.error('UNHANDLED REJECTION:', reason);
});

const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const { TEMPLATES: WORK_ORDER_TEMPLATES, cleanWorkOrderData, renderWorkOrderPdf } = require('./workOrderPdf');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors({
    origin: ['https://weeecycle.net', 'https://chili-cultural-disrupt.ngrok-free.dev', 'http://localhost:3000', 'http://localhost:5173'],
    credentials: true
}));
app.use(express.json({
    limit: '50mb',
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(cookieParser());


// Helper to generate HMAC token
function generateMechanicToken(username) {
    const secret = process.env.SESSION_SECRET || 'fallback_secret_key_2025';
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(username);
    return hmac.digest('hex');
}

// Helper to generate HMAC token for comment moderation one-click links
function generateCommentToken(commentId, action) {
    const secret = process.env.SESSION_SECRET || 'fallback_secret_key_2025';
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(`comment:${commentId}:${action}`);
    return hmac.digest('hex');
}

// Authentication Middleware for Shop Mechanic (/tracker)
function requireMechanicAuth(req, res, next) {
    const token = req.cookies.mechanic_token || req.headers.authorization?.split(' ')[1];
    if (!token) {
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ error: 'Unauthorized. Please login.' });
        }
        return res.redirect('/mechanic-login.html');
    }
    const expectedToken = generateMechanicToken(process.env.MECHANIC_USER || 'steve');
    if (token !== expectedToken) {
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ error: 'Invalid token. Please login.' });
        }
        return res.redirect('/mechanic-login.html');
    }
    next();
}

// Health check (public, no auth)
app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

// Mount protected /tracker route
app.use('/tracker', requireMechanicAuth, express.static(path.join(__dirname, 'tracker')));

// POST /api/mechanic-login
app.post('/api/mechanic-login', (req, res) => {
    const { username, password } = req.body;
    const validUser = process.env.MECHANIC_USER || 'steve';
    const validPass = process.env.MECHANIC_PASS || 'weeecycle2025';

    if (username === validUser && password === validPass) {
        const token = generateMechanicToken(username);
        const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
        res.cookie('mechanic_token', token, {
            httpOnly: true,
            secure: isSecure,
            sameSite: isSecure ? 'none' : 'lax',
            maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
        });
        return res.json({ success: true, token, redirect: '/tracker/' });
    }
    return res.status(401).json({ error: 'Invalid username or password.' });
});

// POST /api/mechanic-logout
app.post('/api/mechanic-logout', (req, res) => {
    const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.clearCookie('mechanic_token', { sameSite: isSecure ? 'none' : 'lax', secure: isSecure });
    res.json({ success: true, redirect: '/mechanic-login.html' });
});

// SQLite Workshop Database Setup (Permanent Server-Side Persistence)
let BetterSQLite;
try { BetterSQLite = require('better-sqlite3'); }
catch (err) { console.error('FATAL: better-sqlite3 failed to load:', err.message); }

const dbPath = process.env.DB_PATH || path.join(__dirname, 'weeecycle-workshop.db');
let workshopDb;

const TRACKING_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function generateJobTrackingCode() {
    for (let attempt = 0; attempt < 25; attempt++) {
        const bytes = crypto.randomBytes(4);
        let suffix = '';
        for (let i = 0; i < 4; i++) suffix += TRACKING_CODE_ALPHABET[bytes[i] % TRACKING_CODE_ALPHABET.length];
        const code = `WC-${suffix}`;
        const exists = workshopDb && workshopDb.prepare('SELECT 1 FROM jobs WHERE trackingCode = ?').get(code);
        if (!exists) return code;
    }
    return `WC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

try {
    if (!BetterSQLite) throw new Error('better-sqlite3 not loaded');
    workshopDb = new BetterSQLite(dbPath);
    workshopDb.exec(`
        CREATE TABLE IF NOT EXISTS customers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            firstName TEXT, lastName TEXT, phone TEXT, email TEXT,
            stripeCustomerId TEXT, address TEXT, city TEXT, state TEXT,
            zipCode TEXT, bikeDonor INTEGER DEFAULT 0, createdAt TEXT, updatedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customerId INTEGER, title TEXT, stage TEXT, bikeModel TEXT,
            estimatedCost TEXT, notes TEXT, createdAt TEXT, updatedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS invoices (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customerId INTEGER, type TEXT, status TEXT, issueDate TEXT,
            dueDate TEXT, items TEXT, subtotal REAL, tax REAL, total REAL,
            stripeInvoiceId TEXT, hostedInvoiceUrl TEXT, notes TEXT,
            createdAt TEXT, updatedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE IF NOT EXISTS work_orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            edition TEXT, customerId INTEGER, data TEXT,
            createdAt TEXT, updatedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS builds (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT, description TEXT, customerId INTEGER,
            createdAt TEXT, updatedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS components (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            buildId INTEGER, type TEXT, name TEXT,
            imageUrls TEXT, price TEXT, description TEXT,
            notes TEXT, sourceUrl TEXT, status TEXT
        );
        CREATE TABLE IF NOT EXISTS orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            buildId INTEGER, componentType TEXT, itemName TEXT,
            vendor TEXT, price TEXT, orderDate TEXT,
            expectedDelivery TEXT, trackingNumber TEXT,
            status TEXT, notes TEXT, createdAt TEXT
        );
        CREATE TABLE IF NOT EXISTS extras (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            buildId INTEGER, name TEXT, category TEXT,
            quantity TEXT, price TEXT, description TEXT,
            notes TEXT, sourceUrl TEXT, imageUrls TEXT,
            status TEXT, createdAt TEXT
        );
        CREATE TABLE IF NOT EXISTS geometry (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            buildId INTEGER UNIQUE, seatTubeCC TEXT,
            seatTubeCT TEXT, effectiveTopTube TEXT,
            stack TEXT, reach TEXT, standOver TEXT,
            headTube TEXT, headTubeAngle TEXT,
            seatTubeAngle TEXT, bbHeight TEXT, bbDrop TEXT,
            chainstay TEXT, wheelbase TEXT, updatedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS blog_comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            post_slug TEXT NOT NULL,
            author_name TEXT NOT NULL,
            author_website TEXT,
            body TEXT NOT NULL,
            status TEXT DEFAULT 'pending',
            ip TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_blog_comments_slug_status ON blog_comments(post_slug, status);
    `);
    // Safe migration: add columns that may not exist in older db files
    for (const sql of [
        "ALTER TABLE customers ADD COLUMN email TEXT",
        "ALTER TABLE customers ADD COLUMN stripeCustomerId TEXT",
        "ALTER TABLE customers ADD COLUMN company TEXT",
        "ALTER TABLE customers ADD COLUMN bikeDonor INTEGER DEFAULT 0",
        "ALTER TABLE invoices ADD COLUMN stripeInvoiceId TEXT",
        "ALTER TABLE invoices ADD COLUMN hostedInvoiceUrl TEXT",
        "ALTER TABLE invoices ADD COLUMN discount REAL DEFAULT 0",
        "ALTER TABLE invoices ADD COLUMN bikeImage TEXT",
        "ALTER TABLE jobs ADD COLUMN trackingCode TEXT",
        "ALTER TABLE jobs ADD COLUMN publicNote TEXT",
        "ALTER TABLE jobs ADD COLUMN estimatedReady TEXT",
        "ALTER TABLE work_orders ADD COLUMN jobId INTEGER",
    ]) { try { workshopDb.exec(sql); } catch (_) {} }
    try { workshopDb.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_tracking_code ON jobs(trackingCode)"); } catch (_) {}

    if (workshopDb) {
        workshopDb.transaction(() => {
            const buildCols = new Set(workshopDb.prepare('PRAGMA table_info(builds)').all().map(c => c.name));
            if (!buildCols.has('isDonated')) workshopDb.exec('ALTER TABLE builds ADD COLUMN isDonated INTEGER NOT NULL DEFAULT 0');
            if (!buildCols.has('donationCancelled')) workshopDb.exec('ALTER TABLE builds ADD COLUMN donationCancelled INTEGER NOT NULL DEFAULT 0');
            workshopDb.exec(`
                CREATE TABLE IF NOT EXISTS calendar_bookings (
                    eventId TEXT PRIMARY KEY,
                    customerId INTEGER,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    repairJobId INTEGER,
                    donationJobId INTEGER,
                    buildId INTEGER,
                    activeJobId INTEGER,
                    startAt TEXT,
                    endAt TEXT,
                    eventUpdated INTEGER NOT NULL DEFAULT 0,
                    payloadHash TEXT,
                    reviewReason TEXT NOT NULL DEFAULT '',
                    retainedAfterCancel INTEGER NOT NULL DEFAULT 0,
                    calendarBlock TEXT,
                    previousRepairStage TEXT,
                    previousDonationStage TEXT,
                    createdAt TEXT NOT NULL,
                    updatedAt TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS calendar_sync_donors (
                    customerId INTEGER PRIMARY KEY,
                    previouslyDonor INTEGER NOT NULL
                );
            `);
        })();
    }

    // Customers who already have a bike-donation intake keep that mark even if the job is later removed.
    try {
        const marked = workshopDb.prepare(`
            UPDATE customers SET bikeDonor = 1
            WHERE COALESCE(bikeDonor, 0) = 0
              AND id IN (
                SELECT customerId FROM jobs
                WHERE (lower(COALESCE(title, '')) LIKE '%bike donation%'
                   OR lower(COALESCE(notes, '')) LIKE '%bike donation%') AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE (cb.donationJobId = jobs.id OR cb.repairJobId = jobs.id) AND (cb.activeJobId IS NOT jobs.id OR cb.kind <> 'donation' OR (cb.status = 'cancelled' AND cb.retainedAfterCancel = 0)))
              )
        `).run();
        if (marked.changes) console.log(`Tagged ${marked.changes} existing bike donor(s).`);
    } catch (err) { console.error('Bike donor backfill failed:', err.message); }

    // Eight Jubilee bikes were invoiced before the public tracker existed.
    // Record each bike once. These rows stay off the Service Board.
    try {
        const historicalDonations = [
            { key: 'jubilee-invoice-009-1', bikeModel: 'Genesis Ground Force', stage: 'Delivered to Jubilee', createdAt: '2026-09-18T16:00:00.000Z' },
            { key: 'jubilee-invoice-009-2', bikeModel: 'Roadmaster', stage: 'Delivered to Jubilee', createdAt: '2026-09-18T16:00:00.000Z' },
            { key: 'jubilee-invoice-017-1', bikeModel: 'Bike', stage: 'Delivered to Jubilee', createdAt: '2026-10-19T16:00:00.000Z' },
            { key: 'jubilee-invoice-017-2', bikeModel: 'Bike', stage: 'Delivered to Jubilee', createdAt: '2026-10-19T16:00:00.000Z' },
            { key: 'jubilee-invoice-019-1', bikeModel: 'Mountain bike', stage: 'Delivered to Jubilee', createdAt: '2026-11-02T16:00:00.000Z' },
            { key: 'jubilee-invoice-019-2', bikeModel: 'Trek Navigator 2.0', stage: 'Delivered to Jubilee', createdAt: '2026-11-02T16:00:00.000Z' },
            { key: 'jubilee-invoice-022-1', bikeModel: '26 inch bike', stage: 'Delivered to Jubilee', createdAt: '2026-12-06T22:45:00.000Z' },
            { key: 'jubilee-invoice-024-1', bikeModel: 'Bike', stage: 'Delivered to Jubilee', createdAt: '2026-12-18T16:33:00.000Z' },
        ];
        const existing = workshopDb.prepare(`SELECT notes FROM jobs WHERE notes LIKE '%jubilee-invoice-%'`).all();
        const seen = new Set(existing.map(row => {
            const match = String(row.notes || '').match(/jubilee-invoice-\d+-\d+/);
            return match ? match[0] : '';
        }));
        const insertDonation = workshopDb.prepare(`
            INSERT INTO jobs (customerId, title, stage, bikeModel, estimatedCost, notes, createdAt, updatedAt)
            VALUES (NULL, 'Bike Donation', ?, ?, '', ?, ?, ?)
        `);
        let added = 0;
        workshopDb.transaction(() => {
            for (const bike of historicalDonations) {
                if (seen.has(bike.key)) continue;
                const notes = `Bike donation for Jubilee Jobs. Historical record ${bike.key}.`;
                insertDonation.run(bike.stage, bike.bikeModel, notes, bike.createdAt, bike.createdAt);
                added += 1;
            }
        })();
        if (added) console.log(`Added ${added} historical Jubilee donation bike(s).`);
        const delivered = workshopDb.prepare(`
            UPDATE jobs SET stage = 'Delivered to Jubilee', updatedAt = ?
            WHERE notes LIKE '%jubilee-invoice-%' AND stage = 'Ready for Jubilee'
        `).run(new Date().toISOString());
        if (delivered.changes) console.log(`Marked ${delivered.changes} historical Jubilee bike(s) delivered.`);
    } catch (err) { console.error('Historical donation backfill failed:', err.message); }
    try { workshopDb.exec("CREATE INDEX IF NOT EXISTS idx_work_orders_job_id ON work_orders(jobId)"); } catch (_) {}

    // Rename the pickup stage so the Service Board matches pickup and delivery.
    try {
        const renamed = workshopDb.prepare(`UPDATE jobs SET stage = ? WHERE stage = ?`)
            .run('Waiting for pickup/deliver', 'Waiting for pickup');
        if (renamed.changes) console.log(`Renamed ${renamed.changes} job(s) to Waiting for pickup/deliver.`);
    } catch (err) { console.error('Pickup stage rename failed:', err.message); }

    // Valid Service Board repair stages (used for Live Repair Status and tracking codes)
    const VALID_REPAIR_STAGE_SQL = `'In the shop','Inspection','Approval','Awaiting for parts','Service','Testing','Waiting for pickup','Waiting for pickup/deliver','Complete'`;

    // Cleanup: remove WC-A2YH (non-repair Bike Donation intake record that should not appear in Live Repair Status)
    try {
        const removed = workshopDb.prepare(
            `DELETE FROM jobs WHERE UPPER(trackingCode) = 'WC-A2YH' AND (stage IS NULL OR stage NOT IN (${VALID_REPAIR_STAGE_SQL}))`
        ).run();
        if (removed.changes) console.log(`Removed non-repair job WC-A2YH (${removed.changes} row).`);
    } catch (err) { console.error('Non-repair job cleanup failed:', err.message); }

    // Backfill: assign every existing repair job a short, unguessable customer tracking code (WC-XXXX)
    try {
        const missingCodes = workshopDb.prepare(
            `SELECT id FROM jobs WHERE (trackingCode IS NULL OR TRIM(trackingCode) = '') AND stage IN (${VALID_REPAIR_STAGE_SQL})`
        ).all();
        if (missingCodes.length) {
            const setCode = workshopDb.prepare('UPDATE jobs SET trackingCode = ? WHERE id = ?');
            workshopDb.transaction(() => {
                for (const j of missingCodes) setCode.run(generateJobTrackingCode(), j.id);
            })();
            console.log(`Backfilled tracking codes for ${missingCodes.length} existing job(s).`);
        }
    } catch (err) { console.error('Tracking code backfill failed:', err.message); }

    // Backfill: give every existing build a Tire component panel (new builds get one from BUILD_COMPONENT_TYPES already)
    try {
        const missingTire = workshopDb.prepare(
            `SELECT id FROM builds WHERE id NOT IN (SELECT buildId FROM components WHERE type='tire')`
        ).all();
        if (missingTire.length) {
            const insertTire = workshopDb.prepare(
                `INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,'tire','Stock / Existing','[]','0.00','','','','installed')`
            );
            workshopDb.transaction(() => { for (const b of missingTire) insertTire.run(b.id); })();
            console.log(`Added Tire component to ${missingTire.length} existing build(s).`);
        }
        const missingTube = workshopDb.prepare(
            `SELECT id FROM builds WHERE id NOT IN (SELECT buildId FROM components WHERE type='innerTube')`
        ).all();
        if (missingTube.length) {
            const insertTube = workshopDb.prepare(
                `INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,'innerTube','Stock / Existing','[]','0.00','','','','installed')`
            );
            workshopDb.transaction(() => { for (const b of missingTube) insertTube.run(b.id); })();
            console.log(`Added Inner Tube component to ${missingTube.length} existing build(s).`);
        }
        const missingPedals = workshopDb.prepare(
            `SELECT id FROM builds WHERE id NOT IN (SELECT buildId FROM components WHERE type='pedals')`
        ).all();
        if (missingPedals.length) {
            const insertPedals = workshopDb.prepare(
                `INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,'pedals','Stock / Existing','[]','0.00','','','','installed')`
            );
            workshopDb.transaction(() => { for (const b of missingPedals) insertPedals.run(b.id); })();
            console.log(`Added Pedals component to ${missingPedals.length} existing build(s).`);
        }
        workshopDb.prepare(
            `UPDATE components
             SET status='installed',
                 name=CASE WHEN name IS NULL OR TRIM(name)='' THEN 'Stock / Existing' ELSE name END,
                 price=CASE WHEN price IS NULL OR price='' THEN '0.00' ELSE price END
             WHERE status='planned' OR (status='installed' AND (name IS NULL OR TRIM(name)=''))`
        ).run();
    } catch (err) { console.error('Tire backfill failed:', err.message); }

    console.log('SQLite workshop database connected.');
} catch (err) {
    console.error('Error opening SQLite database:', err);
}


// REST API Endpoints for Customers (Protected by requireMechanicAuth)
function isBikeDonationText(title, notes) {
    const blob = `${title || ''}\n${notes || ''}`.toLowerCase();
    return blob.includes('bike donation');
}

function markCustomerBikeDonor(customerId) {
    if (!customerId) return;
    try {
        workshopDb.prepare('UPDATE customers SET bikeDonor=1 WHERE id=? AND COALESCE(bikeDonor,0)=0').run(customerId);
    } catch (err) { console.error('Failed to tag bike donor:', err.message); }
}

app.get('/api/customers', requireMechanicAuth, (req, res) => {
    try {
        const donorIds = new Set(
            workshopDb.prepare(`
                SELECT DISTINCT customerId AS id FROM jobs
                WHERE lower(COALESCE(title, '')) LIKE '%bike donation%'
                   OR lower(COALESCE(notes, '')) LIKE '%bike donation%'
            `).all().map(r => r.id)
        );
        const rows = workshopDb.prepare('SELECT * FROM customers ORDER BY id DESC').all().map(c => ({
            ...c,
            bikeDonor: Number(c.bikeDonor) === 1 || donorIds.has(c.id) ? 1 : 0,
        }));
        res.json(rows);
    }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/customers', requireMechanicAuth, (req, res) => {
    const { firstName, lastName, phone, email, stripeCustomerId, address, city, state, zipCode } = req.body;
    const company = String(req.body.company || '').trim();
    const now = new Date().toISOString();
    try {
        const info = workshopDb.prepare(
            `INSERT INTO customers (firstName,lastName,company,phone,email,stripeCustomerId,address,city,state,zipCode,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(firstName, lastName, company, phone, email, stripeCustomerId || null, address, city, state, zipCode, now, now);
        res.json({ id: info.lastInsertRowid, firstName, lastName, company, phone, email, stripeCustomerId, address, city, state, zipCode, createdAt: now, updatedAt: now });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/customers/:id', requireMechanicAuth, (req, res) => {
    const { firstName, lastName, phone, email, stripeCustomerId, address, city, state, zipCode } = req.body;
    const company = String(req.body.company || '').trim();
    const now = new Date().toISOString();
    try {
        workshopDb.prepare(
            `UPDATE customers SET firstName=?,lastName=?,company=?,phone=?,email=?,stripeCustomerId=?,address=?,city=?,state=?,zipCode=?,updatedAt=? WHERE id=?`
        ).run(firstName, lastName, company, phone, email, stripeCustomerId || null, address, city, state, zipCode, now, req.params.id);
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/customers/:id', requireMechanicAuth, (req, res) => {
    try {
        workshopDb.prepare('DELETE FROM jobs WHERE customerId=?').run(req.params.id);
        workshopDb.prepare('DELETE FROM customers WHERE id=?').run(req.params.id);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// REST API Endpoints for Jobs
app.get('/api/jobs', requireMechanicAuth, (req, res) => {
    try {
        const jobs = workshopDb.prepare('SELECT * FROM jobs ORDER BY id DESC').all()
            .map(job => ({ ...job, stage: normalizeRepairStage(job.stage) }));
        res.json(jobs);
    }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/jobs', requireMechanicAuth, (req, res) => {
    const { customerId, title, bikeModel, estimatedCost, notes, publicNote, estimatedReady } = req.body;
    const stage = req.body.stage ? normalizeRepairStage(req.body.stage) : req.body.stage;
    const now = new Date().toISOString();
    const trackingCode = generateJobTrackingCode();
    const cleanPublicNote = String(publicNote || '').trim().slice(0, 500);
    const cleanEstimatedReady = String(estimatedReady || '').trim().slice(0, 80);
    try {
        const info = workshopDb.prepare(
            `INSERT INTO jobs (customerId,title,stage,bikeModel,estimatedCost,notes,trackingCode,publicNote,estimatedReady,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        ).run(customerId, title, stage, bikeModel, estimatedCost, notes, trackingCode, cleanPublicNote, cleanEstimatedReady, now, now);
        if (isBikeDonationText(title, notes)) markCustomerBikeDonor(customerId);
        res.json({
            id: info.lastInsertRowid, customerId, title, stage, bikeModel, estimatedCost, notes,
            trackingCode, publicNote: cleanPublicNote, estimatedReady: cleanEstimatedReady, createdAt: now, updatedAt: now
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/jobs/:id', requireMechanicAuth, (req, res) => {
    const { stage, notes, estimatedCost, bikeModel } = req.body;
    const now = new Date().toISOString();
    try {
        if (stage && !notes && !estimatedCost) {
            workshopDb.prepare(`UPDATE jobs SET stage=?,updatedAt=? WHERE id=?`).run(normalizeRepairStage(stage), now, req.params.id);
        } else {
            // bikeModel is optional here: when a request doesn't send it, the saved bike is left alone (an empty string clears it)
            workshopDb.prepare(`UPDATE jobs SET bikeModel=COALESCE(?,bikeModel),notes=?,estimatedCost=?,updatedAt=? WHERE id=?`)
                .run(bikeModel === undefined ? null : String(bikeModel).slice(0, 200), notes, estimatedCost, now, req.params.id);
        }
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Update customer-facing live repair status fields (publicNote, estimatedReady, optional stage)
app.put('/api/jobs/:id/public-status', requireMechanicAuth, (req, res) => {
    const { publicNote, estimatedReady, stage } = req.body || {};
    const now = new Date().toISOString();
    try {
        const existing = workshopDb.prepare('SELECT * FROM jobs WHERE id=?').get(req.params.id);
        if (!existing) return res.status(404).json({ error: 'Job not found' });
        const nextCode = existing.trackingCode || generateJobTrackingCode();
        const nextPublicNote = publicNote !== undefined ? String(publicNote).trim().slice(0, 500) : (existing.publicNote || '');
        const nextEstimatedReady = estimatedReady !== undefined ? String(estimatedReady).trim().slice(0, 80) : (existing.estimatedReady || '');
        const nextStage = stage ? normalizeRepairStage(String(stage).trim().slice(0, 60)) : normalizeRepairStage(existing.stage);
        workshopDb.prepare(
            `UPDATE jobs SET trackingCode=?, publicNote=?, estimatedReady=?, stage=?, updatedAt=? WHERE id=?`
        ).run(nextCode, nextPublicNote, nextEstimatedReady, nextStage, now, req.params.id);
        res.json({
            success: true,
            id: existing.id,
            trackingCode: nextCode,
            publicNote: nextPublicNote,
            estimatedReady: nextEstimatedReady,
            stage: nextStage,
            updatedAt: now
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/jobs/:id', requireMechanicAuth, (req, res) => {
    try { workshopDb.prepare('DELETE FROM jobs WHERE id=?').run(req.params.id); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// REST API Endpoints for Invoices (Protected by requireMechanicAuth)
app.get('/api/invoices', requireMechanicAuth, (req, res) => {
    try {
        const rows = workshopDb.prepare(
            `SELECT id,customerId,type,status,issueDate,dueDate,items,subtotal,tax,discount,total,stripeInvoiceId,hostedInvoiceUrl,notes,createdAt,updatedAt,
                    (bikeImage IS NOT NULL AND bikeImage != '') AS hasBikeImage
             FROM invoices ORDER BY id DESC`
        ).all();
        res.json(rows.map(row => ({ ...row, hasBikeImage: !!row.hasBikeImage, items: row.items ? JSON.parse(row.items) : [] })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Optional bike photo on a quote/invoice. Stored on the invoice row but only served by the /image endpoint.
const BIKE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
function parseBikeImage(dataUrl) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl || '');
    if (!m || Math.floor(m[2].length * 3 / 4) > BIKE_IMAGE_MAX_BYTES) return null;
    return { type: m[1].toLowerCase(), buffer: Buffer.from(m[2], 'base64') };
}
const BIKE_IMAGE_ERROR = 'Bike photo must be a JPEG, PNG or WebP image under 4 MB.';

app.get('/api/invoices/:id/image', requireMechanicAuth, (req, res) => {
    try {
        const row = workshopDb.prepare('SELECT bikeImage FROM invoices WHERE id=?').get(req.params.id);
        const img = row && parseBikeImage(row.bikeImage);
        if (!img) return res.status(404).json({ error: 'No bike photo on this document' });
        res.set({ 'Content-Type': img.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache' });
        res.send(img.buffer);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/invoices', requireMechanicAuth, (req, res) => {
    const { customerId, type, status, issueDate, dueDate, items, subtotal, tax, total, stripeInvoiceId, hostedInvoiceUrl, notes } = req.body;
    const discount = Math.max(0, parseFloat(req.body.discount) || 0);
    const bikeImage = req.body.bikeImage || null;
    if (bikeImage && !parseBikeImage(bikeImage)) return res.status(400).json({ error: BIKE_IMAGE_ERROR });
    const now = new Date().toISOString();
    const itemsStr = JSON.stringify(items || []);
    try {
        const info = workshopDb.prepare(
            `INSERT INTO invoices (customerId,type,status,issueDate,dueDate,items,subtotal,tax,discount,total,stripeInvoiceId,hostedInvoiceUrl,notes,bikeImage,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(customerId, type, status, issueDate, dueDate, itemsStr, subtotal, tax, discount, total, stripeInvoiceId || null, hostedInvoiceUrl || null, notes, bikeImage, now, now);
        res.json({ id: info.lastInsertRowid, customerId, type, status, issueDate, dueDate, items, subtotal, tax, discount, total, stripeInvoiceId, hostedInvoiceUrl, notes, hasBikeImage: !!bikeImage, createdAt: now, updatedAt: now });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/invoices/:id', requireMechanicAuth, (req, res) => {
    const { customerId, type, status, issueDate, dueDate, items, subtotal, tax, total, stripeInvoiceId, hostedInvoiceUrl, notes } = req.body;
    const discount = Math.max(0, parseFloat(req.body.discount) || 0);
    const changesPhoto = 'bikeImage' in req.body;
    const bikeImage = req.body.bikeImage || null;
    if (bikeImage && !parseBikeImage(bikeImage)) return res.status(400).json({ error: BIKE_IMAGE_ERROR });
    const now = new Date().toISOString();
    const itemsStr = JSON.stringify(items || []);
    try {
        const prev = workshopDb.prepare('SELECT status FROM invoices WHERE id=?').get(req.params.id);
        workshopDb.prepare(
            `UPDATE invoices SET customerId=?,type=?,status=?,issueDate=?,dueDate=?,items=?,subtotal=?,tax=?,discount=?,total=?,stripeInvoiceId=?,hostedInvoiceUrl=?,notes=?,updatedAt=? WHERE id=?`
        ).run(customerId, type, status, issueDate, dueDate, itemsStr, subtotal, tax, discount, total, stripeInvoiceId || null, hostedInvoiceUrl || null, notes, now, req.params.id);
        if (changesPhoto) workshopDb.prepare('UPDATE invoices SET bikeImage=? WHERE id=?').run(bikeImage, req.params.id);
        if (prev && prev.status !== 'Paid' && status === 'Paid') sendReceiptForInvoice(req.params.id, null);
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/invoices/:id', requireMechanicAuth, (req, res) => {
    try { workshopDb.prepare('DELETE FROM invoices WHERE id=?').run(req.params.id); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Stripe API Helpers & Endpoints
function getStripeConfig() {
    const secretKey = (process.env.STRIPE_SECRET_KEY || '').trim();
    const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
    const isMock = !secretKey || secretKey.startsWith('sk_live_...') || secretKey.startsWith('sk_test_...') || secretKey.includes('placeholder');
    return { secretKey, webhookSecret, isMock };
}

// Pass `receipt` ({ paidAt, paidVia }) to send a payment receipt instead of the invoice.
async function sendInvoiceEmail({ customer, invoice, hostedUrl, customMessage, receipt }) {
    if (!customer.email || !customer.email.trim()) {
        throw new Error('Customer has no email address.');
    }
    if (!transporter) {
        throw new Error('Email delivery is not configured on the server (check SMTP/Resend in .env).');
    }

    const items = invoice.items ? (typeof invoice.items === 'string' ? JSON.parse(invoice.items) : invoice.items) : [];
    const isQuote = invoice.type === 'quote';
    const docTitle = receipt ? 'Receipt' : (isQuote ? 'Quote' : 'Invoice');
    const totalFormatted = (parseFloat(invoice.total) || 0).toFixed(2);
    const subtotalFormatted = (parseFloat(invoice.subtotal) || 0).toFixed(2);
    const taxFormatted = (parseFloat(invoice.tax) || 0).toFixed(2);
    const discount = parseFloat(invoice.discount) || 0;

    const itemsHtml = items.map(item => `
        <tr style="border-bottom: 1px solid #f1f5f9;">
            <td style="padding: 10px 8px; color: #1e293b; font-size: 14px;">${item.description}</td>
            <td style="padding: 10px 8px; text-align: center; color: #64748b; font-size: 14px;">${item.quantity || 1}</td>
            <td style="padding: 10px 8px; text-align: right; color: #1e293b; font-size: 14px;">$${(parseFloat(item.price) || 0).toFixed(2)}</td>
            <td style="padding: 10px 8px; text-align: right; font-weight: 600; color: #0f172a; font-size: 14px;">$${((item.quantity || 1) * (parseFloat(item.price) || 0)).toFixed(2)}</td>
        </tr>
    `).join('');

    const paidDate = receipt ? new Date(receipt.paidAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/New_York' }) : '';
    const paidBannerHtml = receipt ? `
        <div style="margin: 28px 0; text-align: center; background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 8px; padding: 16px;">
            <div style="font-size: 20px; font-weight: bold; color: #059669;">✅ PAID $${totalFormatted}</div>
            <p style="margin: 6px 0 0; font-size: 13px; color: #047857;">${paidDate}${receipt.paidVia ? ` • ${receipt.paidVia}` : ''}</p>
        </div>
    ` : '';

    const payButtonHtml = receipt ? paidBannerHtml : hostedUrl ? `
        <div style="margin: 28px 0; text-align: center;">
            <a href="${hostedUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #635bff; color: #ffffff; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px; box-shadow: 0 4px 6px -1px rgba(99, 91, 255, 0.3);">
                💳 Pay Online ($${totalFormatted})
            </a>
            <p style="margin: 10px 0 0; font-size: 12px; color: #64748b;">Accepts Card, Apple Pay, & Google Pay</p>
        </div>
    ` : '';

    const mailHtml = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 620px; margin: 0 auto; color: #1e293b; line-height: 1.6; background: #f8fafc; padding: 24px;">
            <div style="background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
                <div style="background: #FF8000; padding: 24px; text-align: center;">
                    <h1 style="color: #ffffff; margin: 0; font-size: 24px; letter-spacing: -0.5px;">Weeecycle Workshop</h1>
                    <p style="color: #fff; margin: 4px 0 0; font-size: 13px; opacity: 0.9;">Road & Gravel Specialists • Lexington, KY</p>
                </div>
                <div style="padding: 32px 28px;">
                    <h2 style="color: #0f172a; margin-top: 0; font-size: 20px;">Hello ${customer.firstName},</h2>
                    <p style="color: #475569; font-size: 15px; margin-top: 4px;">
                        ${receipt
                            ? `Thank you! We've received your payment for invoice <strong>#${invoice.id}</strong>. This email is your receipt.`
                            : `Here is your ${docTitle.toLowerCase()} <strong>#${invoice.id}</strong> from Weeecycle Workshop.`}
                    </p>
                    ${customMessage ? `<div style="background: #f1f5f9; border-left: 4px solid #FF8000; padding: 12px 16px; margin: 20px 0; border-radius: 4px; font-style: italic; color: #334155;">"${customMessage}"</div>` : ''}
                    
                    ${payButtonHtml}

                    <div style="margin-top: 24px;">
                        <h3 style="font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 8px;">Line Items</h3>
                        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
                            <thead>
                                <tr style="background: #f8fafc; border-bottom: 2px solid #e2e8f0;">
                                    <th style="padding: 8px; text-align: left; font-size: 12px; color: #64748b; text-transform: uppercase;">Description</th>
                                    <th style="padding: 8px; text-align: center; font-size: 12px; color: #64748b; text-transform: uppercase; width: 50px;">Qty</th>
                                    <th style="padding: 8px; text-align: right; font-size: 12px; color: #64748b; text-transform: uppercase; width: 80px;">Price</th>
                                    <th style="padding: 8px; text-align: right; font-size: 12px; color: #64748b; text-transform: uppercase; width: 80px;">Amount</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${itemsHtml}
                            </tbody>
                        </table>

                        <div style="width: 240px; margin-left: auto; margin-top: 12px;">
                            <div style="display: flex; justify-content: space-between; font-size: 13px; color: #64748b; padding: 4px 0;">
                                <span>Subtotal:</span><span>$${subtotalFormatted}</span>
                            </div>
                            <div style="display: flex; justify-content: space-between; font-size: 13px; color: #64748b; padding: 4px 0;">
                                <span>KY Tax (6%):</span><span>$${taxFormatted}</span>
                            </div>
                            ${discount > 0 ? `
                            <div style="display: flex; justify-content: space-between; font-size: 13px; color: #059669; padding: 4px 0;">
                                <span>Discount:</span><span>-$${discount.toFixed(2)}</span>
                            </div>` : ''}
                            <div style="display: flex; justify-content: space-between; font-size: 16px; font-weight: bold; color: #0f172a; border-top: 2px solid #0f172a; padding-top: 8px; margin-top: 4px;">
                                <span>Total:</span><span>$${totalFormatted}</span>
                            </div>
                        </div>
                    </div>

                    ${invoice.notes ? `
                        <div style="margin-top: 28px; padding-top: 16px; border-top: 1px solid #e2e8f0;">
                            <h4 style="margin: 0 0 4px; font-size: 12px; text-transform: uppercase; color: #64748b;">Terms & Notes</h4>
                            <p style="margin: 0; font-size: 13px; color: #64748b; white-space: pre-wrap;">${invoice.notes}</p>
                        </div>
                    ` : ''}
                    
                    <div style="margin-top: 36px; padding-top: 20px; border-top: 1px solid #e2e8f0; text-align: center; font-size: 12px; color: #94a3b8;">
                        <p style="margin: 0;">Weeecycle Workshop • steve@weeecycle.net</p>
                        <p style="margin: 4px 0 0;">Thank you for your business!</p>
                    </div>
                </div>
            </div>
        </div>
    `;

    return transporter.sendMail({
        from: process.env.SMTP_FROM || '"Weeecycle" <steve@weeecycle.net>',
        to: customer.email.trim(),
        subject: receipt
            ? `Weeecycle Workshop Receipt for Invoice #${invoice.id} ($${totalFormatted} paid)`
            : `Weeecycle Workshop ${docTitle} #${invoice.id} ($${totalFormatted})`,
        html: mailHtml
    });
}

// Email a Weeecycle receipt for a paid invoice. Never throws: a mail failure must not undo the payment update.
async function sendReceiptForInvoice(invoiceId, paidVia) {
    try {
        const invoice = workshopDb.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
        if (!invoice || invoice.type !== 'invoice') return;
        const customer = workshopDb.prepare('SELECT * FROM customers WHERE id = ?').get(invoice.customerId);
        if (!customer?.email?.trim()) return;
        await sendInvoiceEmail({ customer, invoice, receipt: { paidAt: new Date(), paidVia } });
        console.log(`[Receipt] Emailed receipt for invoice #${invoiceId} to ${customer.email.trim()}`);
    } catch (err) {
        console.error(`Receipt email error for invoice #${invoiceId}:`, err.message);
    }
}

async function ensureStripeInvoice(invoice, customer) {
    const { secretKey, isMock } = getStripeConfig();

    // Reuse an existing hosted invoice, unless it's a simulator one and a real key is now configured.
    const cachedIsMock = !!invoice.hostedInvoiceUrl && invoice.hostedInvoiceUrl.includes('/mock/');
    if (invoice.hostedInvoiceUrl && (isMock || !cachedIsMock)) {
        return {
            stripeInvoiceId: invoice.stripeInvoiceId,
            hostedInvoiceUrl: invoice.hostedInvoiceUrl,
            isMock: cachedIsMock
        };
    }
    const items = invoice.items ? (typeof invoice.items === 'string' ? JSON.parse(invoice.items) : invoice.items) : [];

    if (isMock) {
        console.log(`[Stripe Simulator] Generating mock Stripe hosted invoice for invoice #${invoice.id}`);
        const mockInvoiceId = 'in_mock_' + Math.random().toString(36).substring(2, 11);
        const mockHostedUrl = `https://invoice.stripe.com/mock/${mockInvoiceId}`;
        const stripeCustomerId = customer.stripeCustomerId || ('cus_mock_' + Math.random().toString(36).substring(2, 11));
        try { workshopDb.prepare('UPDATE customers SET stripeCustomerId=? WHERE id=?').run(stripeCustomerId, customer.id); } catch (_) {}
        const now = new Date().toISOString();
        workshopDb.prepare('UPDATE invoices SET stripeInvoiceId=?,hostedInvoiceUrl=?,status=?,updatedAt=? WHERE id=?')
            .run(mockInvoiceId, mockHostedUrl, 'Sent', now, invoice.id);
        return { stripeInvoiceId: mockInvoiceId, hostedInvoiceUrl: mockHostedUrl, isMock: true };
    }

    const stripe = require('stripe')(secretKey);
    let stripeCustomerId = customer.stripeCustomerId;

    if (stripeCustomerId && !stripeCustomerId.startsWith('cus_mock_')) {
        try {
            await stripe.customers.retrieve(stripeCustomerId);
        } catch (_) {
            stripeCustomerId = null;
        }
    }

    if (!stripeCustomerId || stripeCustomerId.startsWith('cus_mock_')) {
        const stripeCust = await stripe.customers.create({
            name: `${customer.firstName} ${customer.lastName}`.trim(),
            email: customer.email?.trim() || undefined,
            phone: customer.phone || undefined,
            address: customer.address ? {
                line1: customer.address,
                city: customer.city || undefined,
                state: customer.state || undefined,
                postal_code: customer.zipCode || undefined,
                country: 'US'
            } : undefined,
            metadata: { workshopCustomerId: String(customer.id) }
        });
        stripeCustomerId = stripeCust.id;
        try { workshopDb.prepare('UPDATE customers SET stripeCustomerId=? WHERE id=?').run(stripeCustomerId, customer.id); } catch (_) {}
    }

    let kyTaxRateId = null;
    if (items.some(i => i.taxable)) {
        const rates = await stripe.taxRates.list({ limit: 100 });
        let kyTaxRate = rates.data.find(r => r.percentage === 6 && r.active);
        if (!kyTaxRate) {
            kyTaxRate = await stripe.taxRates.create({
                display_name: 'KY Sales Tax',
                description: 'Kentucky Sales Tax (6%)',
                jurisdiction: 'US - KY',
                percentage: 6,
                inclusive: false,
            });
        }
        kyTaxRateId = kyTaxRate.id;
    }

    const stripeInvoice = await stripe.invoices.create({
        customer: stripeCustomerId,
        collection_method: 'send_invoice',
        days_until_due: 30,
        // We finalize manually and email the customer ourselves, so Stripe never sends its own invoice email.
        auto_advance: false,
        description: `Weeecycle Workshop Invoice #${invoice.id}`,
        metadata: { workshopInvoiceId: String(invoice.id), customerId: String(customer.id) }
    });

    for (const item of items) {
        const qty = parseInt(item.quantity) || 1;
        const priceCents = Math.round((parseFloat(item.price) || 0) * 100);
        await stripe.invoiceItems.create({
            customer: stripeCustomerId,
            invoice: stripeInvoice.id,
            amount: priceCents * qty,
            currency: 'usd',
            description: `${item.description}${qty > 1 ? ` (${qty} @ $${parseFloat(item.price).toFixed(2)})` : ''}`,
            tax_rates: item.taxable && kyTaxRateId ? [kyTaxRateId] : []
        });
    }

    const discountAmount = Math.max(0, parseFloat(invoice.discount) || 0);
    if (discountAmount > 0) {
        const discountCents = Math.round(discountAmount * 100);
        const coupon = await stripe.coupons.create({
            amount_off: discountCents,
            currency: 'usd',
            duration: 'once',
            name: `Discount ($${discountAmount.toFixed(2)})`
        });
        await stripe.invoices.update(stripeInvoice.id, {
            discounts: [{ coupon: coupon.id }]
        });
    }

    const finalizedInvoice = await stripe.invoices.finalizeInvoice(stripeInvoice.id, { auto_advance: false });
    const now = new Date().toISOString();
    workshopDb.prepare('UPDATE invoices SET stripeInvoiceId=?,hostedInvoiceUrl=?,status=?,updatedAt=? WHERE id=?')
        .run(finalizedInvoice.id, finalizedInvoice.hosted_invoice_url, 'Sent', now, invoice.id);

    return {
        stripeInvoiceId: finalizedInvoice.id,
        hostedInvoiceUrl: finalizedInvoice.hosted_invoice_url,
        isMock: false
    };
}

// POST /api/invoices/:id/send - Email the invoice (with Stripe pay link) to the customer
app.post('/api/invoices/:id/send', requireMechanicAuth, async (req, res) => {
    try {
        const invoiceId = req.params.id;
        const { customMessage } = req.body;

        const invoice = workshopDb.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
        if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });

        const customer = workshopDb.prepare('SELECT * FROM customers WHERE id = ?').get(invoice.customerId);
        if (!customer) return res.status(404).json({ error: 'Customer not found.' });

        if (!customer.email || !customer.email.trim()) {
            return res.status(400).json({ error: `Cannot send email: ${customer.firstName} ${customer.lastName} has no email address on file.` });
        }

        let stripeInfo = null;
        if (invoice.type === 'invoice') {
            stripeInfo = await ensureStripeInvoice(invoice, customer);
        }

        const hostedUrl = stripeInfo?.hostedInvoiceUrl || invoice.hostedInvoiceUrl || null;
        await sendInvoiceEmail({ customer, invoice, hostedUrl, customMessage });

        if (invoice.status === 'Draft') {
            workshopDb.prepare('UPDATE invoices SET status=?,updatedAt=? WHERE id=?').run('Sent', new Date().toISOString(), invoiceId);
        }

        const updatedInvoice = workshopDb.prepare(
            `SELECT id,customerId,type,status,issueDate,dueDate,items,subtotal,tax,discount,total,stripeInvoiceId,hostedInvoiceUrl,notes,createdAt,updatedAt,
                    (bikeImage IS NOT NULL AND bikeImage != '') AS hasBikeImage
             FROM invoices WHERE id = ?`
        ).get(invoiceId);

        if (updatedInvoice) {
            updatedInvoice.hasBikeImage = !!updatedInvoice.hasBikeImage;
            updatedInvoice.items = updatedInvoice.items ? JSON.parse(updatedInvoice.items) : [];
        }

        res.json({ success: true, emailSent: true, invoice: updatedInvoice });
    } catch (err) {
        console.error('Send invoice error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/webhooks/stripe - Public Webhook for Stripe Events (e.g. invoice.paid)
app.post('/api/webhooks/stripe', async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const { secretKey, webhookSecret, isMock } = getStripeConfig();

    if (isMock || !secretKey) {
        return res.status(400).send('Stripe is not configured in live mode.');
    }

    const stripe = require('stripe')(secretKey);
    let event;

    if (!webhookSecret) {
        // Without signature verification anyone could POST a fake invoice.paid event.
        console.error('Stripe webhook rejected: STRIPE_WEBHOOK_SECRET is not set.');
        return res.status(400).send('Webhook secret not configured.');
    }

    try {
        event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
    } catch (err) {
        console.error('Stripe Webhook signature error:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded') {
        const stripeInvoice = event.data.object;
        console.log(`[Stripe Webhook] Invoice ${stripeInvoice.id} paid successfully.`);
        const now = new Date().toISOString();
        try {
            const row = workshopDb.prepare('SELECT id,status FROM invoices WHERE stripeInvoiceId=?').get(stripeInvoice.id);
            workshopDb.prepare('UPDATE invoices SET status=?,updatedAt=? WHERE stripeInvoiceId=?').run('Paid', now, stripeInvoice.id);
            // Stripe may deliver the same event more than once; only send the receipt on the first transition to Paid.
            if (row && row.status !== 'Paid') sendReceiptForInvoice(row.id, 'Paid online');
            res.json({ received: true });
        } catch (dbErr) {
            console.error('Error updating invoice status from Stripe webhook:', dbErr);
            res.status(500).send('Database error');
        }
    } else {
        res.json({ received: true });
    }
});

// POST /api/public/mock-stripe-pay - Simulator Payment Helper
app.post('/api/public/mock-stripe-pay', (req, res) => {
    const { stripeInvoiceId } = req.body;
    if (!stripeInvoiceId) return res.status(400).json({ error: 'Missing stripeInvoiceId' });
    // Public endpoint: only simulator invoices may be marked paid here, never real Stripe ones.
    if (!String(stripeInvoiceId).startsWith('in_mock_')) return res.status(403).json({ error: 'Only simulator invoices can be paid here.' });
    const now = new Date().toISOString();
    try {
        workshopDb.prepare('UPDATE invoices SET status=?,updatedAt=? WHERE stripeInvoiceId=?').run('Paid', now, stripeInvoiceId);
        res.json({ success: true, stripeInvoiceId, status: 'Paid', updatedAt: now });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// REST API Endpoints for Work Orders / Inspection Checklists (Protected by requireMechanicAuth)
function hydrateWorkOrder(row) {
    let data = {};
    try { data = JSON.parse(row.data || '{}'); } catch (e) { /* damaged row: treated as empty */ }
    return { ...row, data: cleanWorkOrderData(row.edition, data) };
}

app.get('/api/work-order-templates', requireMechanicAuth, (_req, res) => res.json(WORK_ORDER_TEMPLATES));

app.get('/api/work-orders', requireMechanicAuth, (_req, res) => {
    try { res.json(workshopDb.prepare('SELECT * FROM work_orders ORDER BY updatedAt DESC, id DESC').all().map(hydrateWorkOrder)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/work-orders', requireMechanicAuth, (req, res) => {
    const { edition, customerId, jobId, syncStage } = req.body;
    if (!WORK_ORDER_TEMPLATES[edition]) return res.status(400).json({ error: 'Edition must be "rim" or "disc".' });
    const now = new Date().toISOString();
    try {
        const parsedJobId = jobId ? parseInt(jobId) : null;
        const linkedJob = parsedJobId ? workshopDb.prepare('SELECT * FROM jobs WHERE id=?').get(parsedJobId) : null;
        const resolvedCustomerId = customerId ? parseInt(customerId) : (linkedJob?.customerId || null);
        const cleaned = cleanWorkOrderData(edition, req.body.data);
        if (linkedJob) {
            if (!cleaned.header.woTag && linkedJob.trackingCode) cleaned.header.woTag = linkedJob.trackingCode;
            if (!cleaned.header.bike && linkedJob.bikeModel) cleaned.header.bike = linkedJob.bikeModel;
            if (!cleaned.header.date) cleaned.header.date = now.slice(0, 10);
            if (!cleaned.header.customer && resolvedCustomerId) {
                const c = workshopDb.prepare('SELECT firstName,lastName FROM customers WHERE id=?').get(resolvedCustomerId);
                if (c) cleaned.header.customer = `${c.firstName || ''} ${c.lastName || ''}`.trim();
            }
        }
        const info = workshopDb.prepare('INSERT INTO work_orders (edition,customerId,jobId,data,createdAt,updatedAt) VALUES (?,?,?,?,?,?)')
            .run(edition, resolvedCustomerId, linkedJob ? linkedJob.id : null, JSON.stringify(cleaned), now, now);
        if (linkedJob) {
            if (syncStage) {
                workshopDb.prepare('UPDATE jobs SET stage=?, updatedAt=? WHERE id=?').run(normalizeRepairStage(String(syncStage).trim().slice(0, 60)), now, linkedJob.id);
            } else {
                workshopDb.prepare('UPDATE jobs SET updatedAt=? WHERE id=?').run(now, linkedJob.id);
            }
        }
        res.json(hydrateWorkOrder(workshopDb.prepare('SELECT * FROM work_orders WHERE id=?').get(info.lastInsertRowid)));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/work-orders/:id', requireMechanicAuth, (req, res) => {
    try {
        const row = workshopDb.prepare('SELECT * FROM work_orders WHERE id=?').get(req.params.id);
        if (!row) return res.status(404).json({ error: 'Work order not found' });
        const now = new Date().toISOString();
        // Preserve existing jobId when older UI submits without jobId; allow explicit null/empty to unlink
        const nextJobId = req.body.jobId === undefined
            ? (row.jobId || null)
            : (req.body.jobId ? parseInt(req.body.jobId) : null);
        const linkedJob = nextJobId ? workshopDb.prepare('SELECT * FROM jobs WHERE id=?').get(nextJobId) : null;
        const nextCustomerId = req.body.customerId !== undefined
            ? (req.body.customerId ? parseInt(req.body.customerId) : null)
            : (row.customerId || linkedJob?.customerId || null);
        const cleaned = cleanWorkOrderData(row.edition, req.body.data);
        if (linkedJob && !cleaned.header.woTag && linkedJob.trackingCode) {
            cleaned.header.woTag = linkedJob.trackingCode;
        }
        workshopDb.prepare('UPDATE work_orders SET customerId=?,jobId=?,data=?,updatedAt=? WHERE id=?')
            .run(nextCustomerId, linkedJob ? linkedJob.id : null, JSON.stringify(cleaned), now, req.params.id);
        if (linkedJob) {
            const syncStage = req.body.syncStage ? String(req.body.syncStage).trim().slice(0, 60) : null;
            if (syncStage) {
                workshopDb.prepare('UPDATE jobs SET stage=?, updatedAt=? WHERE id=?').run(normalizeRepairStage(syncStage), now, linkedJob.id);
            } else {
                workshopDb.prepare('UPDATE jobs SET updatedAt=? WHERE id=?').run(now, linkedJob.id);
            }
        }
        res.json(hydrateWorkOrder(workshopDb.prepare('SELECT * FROM work_orders WHERE id=?').get(req.params.id)));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// One-click: create or return the linked Work Order for a Service Board job (pre-filled with customer, bike, and WC-XXXX tag)
app.post('/api/jobs/:id/work-order', requireMechanicAuth, (req, res) => {
    const edition = req.body?.edition === 'rim' ? 'rim' : 'disc';
    const now = new Date().toISOString();
    try {
        const job = workshopDb.prepare('SELECT * FROM jobs WHERE id=?').get(req.params.id);
        if (!job) return res.status(404).json({ error: 'Job not found' });

        // Return existing linked work order if one already exists unless forceNew is passed
        if (!req.body?.forceNew) {
            const existing = workshopDb.prepare('SELECT * FROM work_orders WHERE jobId=? ORDER BY updatedAt DESC, id DESC LIMIT 1').get(job.id);
            if (existing) return res.json({ created: false, workOrder: hydrateWorkOrder(existing), job });
        }

        const code = job.trackingCode || generateJobTrackingCode();
        if (!job.trackingCode) {
            workshopDb.prepare('UPDATE jobs SET trackingCode=?, updatedAt=? WHERE id=?').run(code, now, job.id);
            job.trackingCode = code;
        }
        const cust = job.customerId
            ? workshopDb.prepare('SELECT firstName,lastName FROM customers WHERE id=?').get(job.customerId)
            : null;
        const customerName = cust ? `${cust.firstName || ''} ${cust.lastName || ''}`.trim() : '';

        const initialData = cleanWorkOrderData(edition, {
            header: {
                customer: customerName,
                bike: job.bikeModel || '',
                date: now.slice(0, 10),
                tech: 'Steve',
                woTag: code
            }
        });
        const info = workshopDb.prepare('INSERT INTO work_orders (edition,customerId,jobId,data,createdAt,updatedAt) VALUES (?,?,?,?,?,?)')
            .run(edition, job.customerId || null, job.id, JSON.stringify(initialData), now, now);

        // If job is still in initial queue, optionally advance to Inspection when requested
        if (req.body?.advanceToInspection && job.stage === 'In the shop') {
            workshopDb.prepare('UPDATE jobs SET stage=?, updatedAt=? WHERE id=?').run('Inspection', now, job.id);
            job.stage = 'Inspection';
            job.updatedAt = now;
        }

        const createdWo = hydrateWorkOrder(workshopDb.prepare('SELECT * FROM work_orders WHERE id=?').get(info.lastInsertRowid));
        res.json({ created: true, workOrder: createdWo, job });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/work-orders/:id', requireMechanicAuth, (req, res) => {
    try { workshopDb.prepare('DELETE FROM work_orders WHERE id=?').run(req.params.id); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

const workOrderPdfName = (order) => `work-order-${String(order.data.header.woTag || order.id).replace(/[^\w.-]+/g, '_').slice(0, 40)}.pdf`;

app.get('/api/work-orders/:id/pdf', requireMechanicAuth, async (req, res) => {
    try {
        const row = workshopDb.prepare('SELECT * FROM work_orders WHERE id=?').get(req.params.id);
        if (!row) return res.status(404).json({ error: 'Work order not found' });
        const order = hydrateWorkOrder(row);
        const pdf = await renderWorkOrderPdf(order);
        res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${workOrderPdfName(order)}"`, 'Cache-Control': 'no-store' });
        res.send(pdf);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Builds, Components, Orders, Extras, Geometry ─────────────────────────────

const BUILD_COMPONENT_TYPES = ['frame','wheelset','bottomBracket','crank','pedals','frontDerailleur','rearDerailleur','levers','cassette','chain','seat','seatPost','headset','stem','fork','handlebars','tire','innerTube'];

// Helper: parse imageUrls JSON from SQLite row
function parseImageUrls(row) {
    try { return row.imageUrls ? JSON.parse(row.imageUrls) : []; }
    catch (_) { return []; }
}

// GET /api/builds — returns all builds + all nested data for sync
app.get('/api/builds', requireMechanicAuth, (_req, res) => {
    try {
        const builds = workshopDb.prepare('SELECT * FROM builds ORDER BY createdAt ASC').all();
        const components = workshopDb.prepare('SELECT * FROM components ORDER BY id ASC').all()
            .map(r => ({ ...r, imageUrls: parseImageUrls(r) }));
        const orders = workshopDb.prepare('SELECT * FROM orders ORDER BY id ASC').all();
        const extras = workshopDb.prepare('SELECT * FROM extras ORDER BY id ASC').all()
            .map(r => ({ ...r, imageUrls: parseImageUrls(r) }));
        const geometry = workshopDb.prepare('SELECT * FROM geometry ORDER BY id ASC').all();
        res.json({ builds, components, orders, extras, geometry });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/builds — create build + 15 component stubs
app.post('/api/builds', requireMechanicAuth, (req, res) => {
    const { name, description } = req.body;
    const now = new Date().toISOString();
    try {
        const buildInfo = workshopDb.prepare(
            `INSERT INTO builds (name,description,createdAt,updatedAt) VALUES (?,?,?,?)`
        ).run(name || 'Untitled Build', description || '', now, now);
        const buildId = buildInfo.lastInsertRowid;

        const insertComp = workshopDb.prepare(
            `INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,?,?,?,?,?,?,?,?)`
        );
        const components = [];
        workshopDb.transaction(() => {
            for (const type of BUILD_COMPONENT_TYPES) {
                const ci = insertComp.run(buildId, type, 'Stock / Existing', '[]', '0.00', '', '', '', 'installed');
                components.push({ id: ci.lastInsertRowid, buildId, type, name: 'Stock / Existing', imageUrls: [], price: '0.00', description: '', notes: '', sourceUrl: '', status: 'installed' });
            }
        })();

        res.json({ build: { id: buildId, name, description: description || '', customerId: null, createdAt: now, updatedAt: now }, components });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/builds/:id — update build name / description / customerId
app.put('/api/builds/:id', requireMechanicAuth, (req, res) => {
    const { name, description, customerId } = req.body;
    const now = new Date().toISOString();
    try {
        workshopDb.prepare(`UPDATE builds SET name=?,description=?,customerId=?,updatedAt=? WHERE id=?`)
            .run(name, description || '', customerId !== undefined ? customerId : null, now, req.params.id);
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/builds/:id — cascade delete build + all children
app.delete('/api/builds/:id', requireMechanicAuth, (req, res) => {
    try {
        workshopDb.transaction(() => {
            workshopDb.prepare('DELETE FROM components WHERE buildId=?').run(req.params.id);
            workshopDb.prepare('DELETE FROM orders WHERE buildId=?').run(req.params.id);
            workshopDb.prepare('DELETE FROM extras WHERE buildId=?').run(req.params.id);
            workshopDb.prepare('DELETE FROM geometry WHERE buildId=?').run(req.params.id);
            workshopDb.prepare('DELETE FROM builds WHERE id=?').run(req.params.id);
        })();
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/components — adds a single missing component stub to an existing build
// (used to self-heal builds created before a component type like "tire" existed)
app.post('/api/components', requireMechanicAuth, (req, res) => {
    const { buildId, type } = req.body;
    if (!buildId || !BUILD_COMPONENT_TYPES.includes(type)) return res.status(400).json({ error: 'Invalid buildId or component type.' });
    try {
        const build = workshopDb.prepare('SELECT id FROM builds WHERE id=?').get(buildId);
        if (!build) return res.status(404).json({ error: 'Build not found on the server.' });
        const existing = workshopDb.prepare('SELECT * FROM components WHERE buildId=? AND type=?').get(buildId, type);
        if (existing) return res.json({ ...existing, imageUrls: parseImageUrls(existing) });
        const info = workshopDb.prepare(
            `INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,?,'Stock / Existing','[]','0.00','','','','installed')`
        ).run(buildId, type);
        res.json({ id: info.lastInsertRowid, buildId: parseInt(buildId), type, name: 'Stock / Existing', imageUrls: [], price: '0.00', description: '', notes: '', sourceUrl: '', status: 'installed' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/builds/:id/complete-remaining — mark all unstarted/blank components as installed at $0.00
app.post('/api/builds/:id/complete-remaining', requireMechanicAuth, (req, res) => {
    const buildId = req.params.id;
    try {
        const build = workshopDb.prepare('SELECT id FROM builds WHERE id=?').get(buildId);
        if (!build) return res.status(404).json({ error: 'Build not found.' });
        const now = new Date().toISOString();
        const info = workshopDb.prepare(
            `UPDATE components
             SET status='installed',
                 name=CASE WHEN name IS NULL OR TRIM(name)='' THEN 'Stock / Existing' ELSE name END,
                 price=CASE WHEN price IS NULL OR price='' THEN '0.00' ELSE price END
             WHERE buildId=? AND (status='planned' OR name IS NULL OR TRIM(name)='')`
        ).run(buildId);
        workshopDb.prepare('UPDATE builds SET updatedAt=? WHERE id=?').run(now, buildId);
        res.json({ success: true, updated: info.changes });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/components/:id — update a single component
app.put('/api/components/:id', requireMechanicAuth, (req, res) => {
    const { name, price, description, notes, sourceUrl, status, imageUrls } = req.body;
    const imageUrlsStr = JSON.stringify(Array.isArray(imageUrls) ? imageUrls : []);
    try {
        // also bump build updatedAt
        const comp = workshopDb.prepare('SELECT buildId FROM components WHERE id=?').get(req.params.id);
        if (comp) {
            workshopDb.prepare('UPDATE builds SET updatedAt=? WHERE id=?')
                .run(new Date().toISOString(), comp.buildId);
        }
        workshopDb.prepare(
            `UPDATE components SET name=?,price=?,description=?,notes=?,sourceUrl=?,status=?,imageUrls=? WHERE id=?`
        ).run(name || '', price || '', description || '', notes || '', sourceUrl || '', status || 'planned', imageUrlsStr, req.params.id);
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/builds/:id/orders
app.get('/api/builds/:id/orders', requireMechanicAuth, (req, res) => {
    try { res.json(workshopDb.prepare('SELECT * FROM orders WHERE buildId=? ORDER BY id ASC').all(req.params.id)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/builds/:id/orders
app.post('/api/builds/:id/orders', requireMechanicAuth, (req, res) => {
    const { componentType, itemName, vendor, price, orderDate, expectedDelivery, trackingNumber, status, notes } = req.body;
    const now = new Date().toISOString();
    try {
        const info = workshopDb.prepare(
            `INSERT INTO orders (buildId,componentType,itemName,vendor,price,orderDate,expectedDelivery,trackingNumber,status,notes,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        ).run(req.params.id, componentType || '', itemName || '', vendor || '', price || '', orderDate || '', expectedDelivery || '', trackingNumber || '', status || 'pending', notes || '', now);
        res.json({ id: info.lastInsertRowid, buildId: parseInt(req.params.id), componentType, itemName, vendor, price, orderDate, expectedDelivery, trackingNumber, status, notes, createdAt: now });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id
app.put('/api/orders/:id', requireMechanicAuth, (req, res) => {
    const { componentType, itemName, vendor, price, orderDate, expectedDelivery, trackingNumber, status, notes } = req.body;
    try {
        workshopDb.prepare(
            `UPDATE orders SET componentType=?,itemName=?,vendor=?,price=?,orderDate=?,expectedDelivery=?,trackingNumber=?,status=?,notes=? WHERE id=?`
        ).run(componentType || '', itemName || '', vendor || '', price || '', orderDate || '', expectedDelivery || '', trackingNumber || '', status || 'pending', notes || '', req.params.id);
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/orders/:id
app.delete('/api/orders/:id', requireMechanicAuth, (req, res) => {
    try { workshopDb.prepare('DELETE FROM orders WHERE id=?').run(req.params.id); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/builds/:id/extras
app.get('/api/builds/:id/extras', requireMechanicAuth, (req, res) => {
    try {
        const rows = workshopDb.prepare('SELECT * FROM extras WHERE buildId=? ORDER BY id ASC').all(req.params.id);
        res.json(rows.map(r => ({ ...r, imageUrls: parseImageUrls(r) })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/builds/:id/extras
app.post('/api/builds/:id/extras', requireMechanicAuth, (req, res) => {
    const { name, category, quantity, price, description, notes, sourceUrl, imageUrls, status } = req.body;
    const now = new Date().toISOString();
    const imageUrlsStr = JSON.stringify(Array.isArray(imageUrls) ? imageUrls : []);
    try {
        const info = workshopDb.prepare(
            `INSERT INTO extras (buildId,name,category,quantity,price,description,notes,sourceUrl,imageUrls,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        ).run(req.params.id, name || '', category || '', quantity || '1', price || '', description || '', notes || '', sourceUrl || '', imageUrlsStr, status || 'planned', now);
        res.json({ id: info.lastInsertRowid, buildId: parseInt(req.params.id), name, category, quantity, price, description, notes, sourceUrl, imageUrls: imageUrls || [], status, createdAt: now });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/extras/:id
app.put('/api/extras/:id', requireMechanicAuth, (req, res) => {
    const { name, category, quantity, price, description, notes, sourceUrl, imageUrls, status } = req.body;
    const imageUrlsStr = JSON.stringify(Array.isArray(imageUrls) ? imageUrls : []);
    try {
        workshopDb.prepare(
            `UPDATE extras SET name=?,category=?,quantity=?,price=?,description=?,notes=?,sourceUrl=?,imageUrls=?,status=? WHERE id=?`
        ).run(name || '', category || '', quantity || '1', price || '', description || '', notes || '', sourceUrl || '', imageUrlsStr, status || 'planned', req.params.id);
        res.json({ success: true, id: req.params.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/extras/:id
app.delete('/api/extras/:id', requireMechanicAuth, (req, res) => {
    try { workshopDb.prepare('DELETE FROM extras WHERE id=?').run(req.params.id); res.json({ success: true }); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/builds/:id/geometry
app.get('/api/builds/:id/geometry', requireMechanicAuth, (req, res) => {
    try {
        const row = workshopDb.prepare('SELECT * FROM geometry WHERE buildId=?').get(req.params.id);
        res.json(row || null);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/builds/:id/geometry — upsert
app.put('/api/builds/:id/geometry', requireMechanicAuth, (req, res) => {
    const f = req.body;
    const now = new Date().toISOString();
    try {
        workshopDb.prepare(`
            INSERT INTO geometry (buildId,seatTubeCC,seatTubeCT,effectiveTopTube,stack,reach,standOver,headTube,headTubeAngle,seatTubeAngle,bbHeight,bbDrop,chainstay,wheelbase,updatedAt)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(buildId) DO UPDATE SET
                seatTubeCC=excluded.seatTubeCC, seatTubeCT=excluded.seatTubeCT,
                effectiveTopTube=excluded.effectiveTopTube, stack=excluded.stack,
                reach=excluded.reach, standOver=excluded.standOver,
                headTube=excluded.headTube, headTubeAngle=excluded.headTubeAngle,
                seatTubeAngle=excluded.seatTubeAngle, bbHeight=excluded.bbHeight,
                bbDrop=excluded.bbDrop, chainstay=excluded.chainstay,
                wheelbase=excluded.wheelbase, updatedAt=excluded.updatedAt
        `).run(req.params.id, f.seatTubeCC||'', f.seatTubeCT||'', f.effectiveTopTube||'', f.stack||'', f.reach||'', f.standOver||'', f.headTube||'', f.headTubeAngle||'', f.seatTubeAngle||'', f.bbHeight||'', f.bbDrop||'', f.chainstay||'', f.wheelbase||'', now);
        const row = workshopDb.prepare('SELECT * FROM geometry WHERE buildId=?').get(req.params.id);
        res.json(row);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/builds/migrate — one-time push of a local build + all its children
app.post('/api/builds/migrate', requireMechanicAuth, (req, res) => {
    const { build, components = [], orders = [], extras = [], geometry } = req.body;
    const now = new Date().toISOString();
    try {
        // Deduplicate: skip if same name + createdAt already exists
        const existing = workshopDb.prepare('SELECT id FROM builds WHERE name=? AND createdAt=?').get(build.name, build.createdAt || now);
        if (existing) {
            return res.json({ skipped: true, buildId: existing.id });
        }
        let newBuildId;
        workshopDb.transaction(() => {
            const bi = workshopDb.prepare(
                `INSERT INTO builds (name,description,customerId,createdAt,updatedAt) VALUES (?,?,?,?,?)`
            ).run(build.name || 'Untitled', build.description || '', build.customerId || null, build.createdAt || now, build.updatedAt || now);
            newBuildId = bi.lastInsertRowid;

            const insertComp = workshopDb.prepare(
                `INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,?,?,?,?,?,?,?,?)`
            );
            for (const c of components) {
                insertComp.run(newBuildId, c.type, c.name||'', JSON.stringify(Array.isArray(c.imageUrls)?c.imageUrls:[]), c.price||'', c.description||'', c.notes||'', c.sourceUrl||'', c.status||'planned');
            }
            const insertOrder = workshopDb.prepare(
                `INSERT INTO orders (buildId,componentType,itemName,vendor,price,orderDate,expectedDelivery,trackingNumber,status,notes,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
            );
            for (const o of orders) {
                insertOrder.run(newBuildId, o.componentType||'', o.itemName||'', o.vendor||'', o.price||'', o.orderDate||'', o.expectedDelivery||'', o.trackingNumber||'', o.status||'pending', o.notes||'', o.createdAt||now);
            }
            const insertExtra = workshopDb.prepare(
                `INSERT INTO extras (buildId,name,category,quantity,price,description,notes,sourceUrl,imageUrls,status,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`
            );
            for (const e of extras) {
                insertExtra.run(newBuildId, e.name||'', e.category||'', e.quantity||'1', e.price||'', e.description||'', e.notes||'', e.sourceUrl||'', JSON.stringify(Array.isArray(e.imageUrls)?e.imageUrls:[]), e.status||'planned', e.createdAt||now);
            }
            if (geometry) {
                workshopDb.prepare(`
                    INSERT OR REPLACE INTO geometry (buildId,seatTubeCC,seatTubeCT,effectiveTopTube,stack,reach,standOver,headTube,headTubeAngle,seatTubeAngle,bbHeight,bbDrop,chainstay,wheelbase,updatedAt)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                `).run(newBuildId, geometry.seatTubeCC||'', geometry.seatTubeCT||'', geometry.effectiveTopTube||'', geometry.stack||'', geometry.reach||'', geometry.standOver||'', geometry.headTube||'', geometry.headTubeAngle||'', geometry.seatTubeAngle||'', geometry.bbHeight||'', geometry.bbDrop||'', geometry.chainstay||'', geometry.wheelbase||'', geometry.updatedAt||now);
            }
        })();
        res.json({ success: true, buildId: newBuildId });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// Find a customer by phone and update them, or create a new one. Used by public signup and booking.
function upsertPublicCustomer({ firstName, lastName, phone, email, address, city, state, zipCode, bikeDonor }) {
    const now = new Date().toISOString();
    const donorFlag = bikeDonor ? 1 : 0;
    const existing = workshopDb.prepare('SELECT * FROM customers WHERE phone=?').get(phone.trim());
    if (existing) {
        workshopDb.prepare(`UPDATE customers SET firstName=?,lastName=?,email=?,address=?,city=?,state=?,zipCode=?,bikeDonor=CASE WHEN ?=1 THEN 1 ELSE COALESCE(bikeDonor,0) END,updatedAt=? WHERE id=?`)
            .run(firstName.trim(), lastName.trim(), email?.trim() || existing.email, address?.trim(), city?.trim(), state, zipCode?.trim(), donorFlag, now, existing.id);
        return { customerId: existing.id, isNewCustomer: false };
    }
    const info = workshopDb.prepare(`INSERT INTO customers (firstName,lastName,phone,email,address,city,state,zipCode,bikeDonor,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(firstName.trim(), lastName.trim(), phone.trim(), email?.trim() || null, address?.trim(), city?.trim(), state, zipCode?.trim(), donorFlag, now, now);
    return { customerId: info.lastInsertRowid, isNewCustomer: true };
}

const CALENDAR_BOOKING_URL = 'https://calendar.google.com/calendar/appointments/schedules/AcZssZ3x6SwQu0mqha83rJVX_iWqzLIz2XDzxFz01k9106CX66tHPRbispkzi-2oZc-gdBV1BngHI9bY';
function calendarBookingGone(_req, res) {
    res.status(410).json({ error: 'Online booking moved to our calendar', bookingUrl: CALENDAR_BOOKING_URL });
}

app.post('/api/public/signup', calendarBookingGone);

app.post('/api/public/donate', (req, res) => {
    const { fullname, address, phone, email, bikeType } = req.body;
    if (!fullname || !phone || !address || !bikeType) {
        return res.status(400).json({ error: 'Required fields missing.' });
    }
    
    try {
        if (transporter) {
            transporter.sendMail({
                from: process.env.SMTP_FROM || '"Weeecycle" <steve@weeecycle.net>',
                to: 'steve@weeecycle.net',
                subject: `🚲 New Bike Donation: ${fullname}`,
                html: `
                    <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
                        <div style="background:#00b67a;padding:20px;border-radius:8px 8px 0 0;">
                            <h2 style="color:#fff;margin:0;font-size:20px;">🚲 New Bike Donation (Jubilee Jobs)</h2>
                        </div>
                        <div style="background:#fff;padding:24px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;">
                            <table style="width:100%;border-collapse:collapse;font-size:14px;">
                                <tr style="border-bottom:1px solid #f1f5f9;"><td style="padding:8px 4px;color:#64748b;width:40%;">Name</td><td style="padding:8px 4px;font-weight:bold;">${fullname}</td></tr>
                                <tr style="border-bottom:1px solid #f1f5f9;"><td style="padding:8px 4px;color:#64748b;">Phone</td><td style="padding:8px 4px;">${phone}</td></tr>
                                <tr style="border-bottom:1px solid #f1f5f9;"><td style="padding:8px 4px;color:#64748b;">Email</td><td style="padding:8px 4px;">${email || '—'}</td></tr>
                                <tr style="border-bottom:1px solid #f1f5f9;"><td style="padding:8px 4px;color:#64748b;">Pickup Address</td><td style="padding:8px 4px;">${address}</td></tr>
                                <tr><td style="padding:8px 4px;color:#64748b;">Bike Type</td><td style="padding:8px 4px;font-weight:bold;color:#00b67a;">${bikeType}</td></tr>
                            </table>
                        </div>
                    </div>
                `
            }, (err) => { if (err) console.error('Donation notification email failed:', err); });
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── Instant Quote & Booking ──────────────────────────────────────────────────
// Drop-off windows per weekday (0 = Sunday). Wednesday is off.
const BOOKING_SCHEDULE = {
    0: ['evening'],             // Sunday
    1: ['evening'],             // Monday
    2: ['evening'],             // Tuesday
    3: [],                      // Wednesday: closed
    4: ['evening'],             // Thursday
    5: ['evening'],             // Friday
    6: ['morning', 'evening'],  // Saturday
};
const BOOKING_CAPACITY = 2;      // bikes per window
const BOOKING_DAYS_AHEAD = 14;   // how far out customers can book (starting tomorrow)
const BOOKING_TZ = 'America/New_York';
const BOOKING_WINDOW_LABELS = { morning: 'Morning 9 AM–12 PM', evening: 'Evening 6–8 PM' };
const SERVICE_CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, 'services.json'), 'utf8'));

try {
    workshopDb?.exec(`
        CREATE TABLE IF NOT EXISTS bookings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customerId INTEGER, jobId INTEGER,
            date TEXT NOT NULL, dropWindow TEXT NOT NULL,
            items TEXT, estimate REAL, needsQuote INTEGER DEFAULT 0,
            bikeModel TEXT, notes TEXT, createdAt TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_bookings_slot ON bookings(date, dropWindow);
    `);
} catch (err) { console.error('Bookings table setup failed:', err.message); }

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function bookingTodayISO() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: BOOKING_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function bookingDateLabel(iso) {
    return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
}

// A booked slot only counts while its tracker job still exists, so deleting the job frees the slot.
function bookingSlotCount(date, window) {
    return workshopDb.prepare(
        `SELECT COUNT(*) AS n FROM bookings b JOIN jobs j ON j.id = b.jobId WHERE b.date=? AND b.dropWindow=?`
    ).get(date, window).n;
}

function bookingAvailability() {
    const blocked = new Set(JSON.parse(workshopDb.prepare(`SELECT value FROM settings WHERE key='booking_blocked_dates'`).get()?.value || '[]'));
    const today = new Date(`${bookingTodayISO()}T12:00:00Z`);
    const days = [];
    for (let i = 1; i <= BOOKING_DAYS_AHEAD; i++) {
        const d = new Date(today);
        d.setUTCDate(d.getUTCDate() + i);
        const date = d.toISOString().slice(0, 10);
        const windows = (BOOKING_SCHEDULE[d.getUTCDay()] || []).map(w => {
            const left = blocked.has(date) ? 0 : Math.max(0, BOOKING_CAPACITY - bookingSlotCount(date, w));
            return { id: w, label: BOOKING_WINDOW_LABELS[w], spotsLeft: left };
        });
        days.push({ date, label: bookingDateLabel(date), windows });
    }
    return days;
}

// Recalculate prices from services.json; never trust totals sent by the browser.
function priceBookingItems(selected) {
    if (!Array.isArray(selected) || selected.length === 0) throw new Error('Please choose at least one service.');
    const byId = new Map([...SERVICE_CATALOG.packages.map(p => [p.id, { ...p, isPackage: true }]), ...SERVICE_CATALOG.alacarte.map(a => [a.id, a])]);
    const items = [];
    const seen = new Set();
    for (const sel of selected) {
        const svc = byId.get(sel?.id);
        if (!svc || seen.has(svc.id)) throw new Error('Invalid service selection.');
        seen.add(svc.id);
        const qty = svc.isPackage ? 1 : Math.floor(Number(sel.qty) || 1);
        if (qty < 1 || qty > (svc.maxQty || 1)) throw new Error(`Invalid quantity for ${svc.name}.`);
        items.push({ id: svc.id, name: svc.name, qty, price: svc.price, lineTotal: svc.price == null ? null : svc.price * qty });
    }
    if (items.filter(i => byId.get(i.id).isPackage).length > 1) throw new Error('Please choose only one package.');
    const estimate = items.reduce((sum, i) => sum + (i.lineTotal || 0), 0);
    const needsQuote = items.some(i => i.price == null);
    return { items, estimate, needsQuote };
}

const bookingRateLimit = new Map(); // ip -> [timestamps]
function bookingRateLimited(ip) {
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = (bookingRateLimit.get(ip) || []).filter(t => t > hourAgo);
    recent.push(Date.now());
    bookingRateLimit.set(ip, recent);
    return recent.length > 8;
}

app.get('/api/public/availability', calendarBookingGone);

app.post('/api/public/book', calendarBookingGone);

// ─── Public Live Repair Status Lookup ──────────────────────────────────────────

const statusLookupRateLimit = new Map();
function statusLookupRateLimited(ip) {
    const now = Date.now();
    const recent = (statusLookupRateLimit.get(ip) || []).filter(t => now - t < 15 * 60 * 1000);
    recent.push(now);
    statusLookupRateLimit.set(ip, recent);
    return recent.length > 30;
}

function summarizeWorkOrderProgress(woRow) {
    if (!woRow) return null;
    try {
        const order = hydrateWorkOrder(woRow);
        const tpl = WORK_ORDER_TEMPLATES[order.edition];
        if (!tpl) return null;
        let totalItems = 0, completedItems = 0, passedItems = 0, adjustedItems = 0, recommendItems = 0;
        const sections = tpl.sections.map(sec => ({
            title: sec.title,
            items: sec.items.map(it => {
                totalItems++;
                const r = order.data.items[it.id] || {};
                if (r.pass) passedItems++;
                if (r.adjusted) adjustedItems++;
                if (r.recommend) recommendItems++;
                if (r.pass || r.adjusted) completedItems++;
                return {
                    id: it.id,
                    title: it.title,
                    pass: !!r.pass,
                    adjusted: !!r.adjusted,
                    recommend: !!r.recommend,
                    notes: String(r.notes || '').trim()
                };
            })
        }));
        const h = order.data.header || {};
        return {
            edition: tpl.editionLabel,
            woTag: h.woTag || '',
            totalItems,
            completedItems,
            passedItems,
            adjustedItems,
            recommendItems,
            measurements: {
                chainWear: String(h.chainWear || '').trim(),
                tirePressure: String(h.tirePressure || '').trim(),
                rotorThickness: String(h.rotorThickness || '').trim(),
            },
            remarks: String(order.data.remarks || '').trim(),
            dateCompleted: order.data.dateCompleted || '',
            sections
        };
    } catch (_) {
        return null;
    }
}

const VALID_REPAIR_STAGES = new Set([
    'In the shop',
    'Inspection',
    'Approval',
    'Awaiting for parts',
    'Service',
    'Testing',
    'Waiting for pickup',
    'Waiting for pickup/deliver',
    'Complete',
]);

function normalizeRepairStage(stage) {
    const value = String(stage || '').trim();
    if (value === 'Waiting for pickup') return 'Waiting for pickup/deliver';
    return value;
}

function donationPublicStage(stage, calendarDonation) {
    const value = String(stage || '').trim();
    if (value === 'Complete' || value === 'Delivered to Jubilee') return { key: 'delivered', label: 'Delivered to Jubilee Jobs' };
    if (value === 'Waiting for pickup' || value === 'Waiting for pickup/deliver' || value === 'Ready for Jubilee') return { key: 'ready', label: 'Ready for Jubilee Jobs' };
    if (['In the shop', 'Inspection', 'Approval', 'Awaiting for parts', 'Service', 'Testing'].includes(value)) {
        return { key: 'preparing', label: 'Being prepared' };
    }
    return { key: 'received', label: 'Received' };
}

function publicDonationBikeType(model) {
    let text = String(model || '').replace(/\s+/g, ' ').trim();
    if (!text || text === 'Customer Bike' || /@|\d{3}/.test(text)) return 'Bike';
    // Donors sometimes type a condition note after the bike type. Keep the type only.
    const stop = text.search(/[.!?;](?:\s|$)/);
    if (stop >= 0) text = text.slice(0, stop).trim();
    text = text.replace(/[,:]+$/g, '').trim();
    if (!text || text.length > 32) return 'Bike';
    return text;
}

function donationMonthLabel(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/New_York' });
}

// Public donation tracker. Counts and stages only — no names, phones, emails, or addresses.
app.get('/api/public/donation-tracker', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const jobs = workshopDb.prepare(`
            SELECT stage, bikeModel, createdAt,
                   EXISTS (SELECT 1 FROM calendar_bookings cb WHERE cb.donationJobId = jobs.id) AS calendarDonation
            FROM jobs
            WHERE (LOWER(COALESCE(title, '')) LIKE '%bike donation%'
               OR LOWER(COALESCE(notes, '')) LIKE '%bike donation%') AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE (cb.donationJobId = jobs.id OR cb.repairJobId = jobs.id) AND (cb.activeJobId IS NOT jobs.id OR cb.kind <> 'donation' OR (cb.status = 'cancelled' AND cb.retainedAfterCancel = 0)))
               AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE cb.donationJobId = jobs.id AND jobs.stage = 'Intake')
            ORDER BY datetime(createdAt) DESC, id DESC
        `).all();
        const donorCount = workshopDb.prepare(`
            SELECT COUNT(*) AS n FROM customers
            WHERE (
                COALESCE(bikeDonor, 0) = 1
                OR id IN (
                    SELECT customerId FROM jobs
                    WHERE (LOWER(COALESCE(title, '')) LIKE '%bike donation%'
                       OR LOWER(COALESCE(notes, '')) LIKE '%bike donation%') AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE (cb.donationJobId = jobs.id OR cb.repairJobId = jobs.id) AND (cb.activeJobId IS NOT jobs.id OR cb.kind <> 'donation' OR (cb.status = 'cancelled' AND cb.retainedAfterCancel = 0)))
                       AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE cb.donationJobId = jobs.id AND jobs.stage = 'Intake')
                )
            )
            AND NOT (
                EXISTS (
                    SELECT 1 FROM jobs
                    JOIN calendar_bookings cb ON cb.donationJobId = jobs.id
                    WHERE jobs.customerId = customers.id AND jobs.stage = 'Intake'
                )
                AND NOT EXISTS (
                    SELECT 1 FROM jobs
                    WHERE jobs.customerId = customers.id
                      AND (LOWER(COALESCE(title, '')) LIKE '%bike donation%'
                       OR LOWER(COALESCE(notes, '')) LIKE '%bike donation%')
                      AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE (cb.donationJobId = jobs.id OR cb.repairJobId = jobs.id) AND (cb.activeJobId IS NOT jobs.id OR cb.kind <> 'donation' OR (cb.status = 'cancelled' AND cb.retainedAfterCancel = 0)))
                      AND NOT EXISTS (SELECT 1 FROM calendar_bookings cb WHERE cb.donationJobId = jobs.id AND jobs.stage = 'Intake')
                )
                AND COALESCE((SELECT previouslyDonor FROM calendar_sync_donors WHERE customerId = customers.id), 0) = 0
            )
        `).get().n;
        const year = new Date().toLocaleString('en-US', { year: 'numeric', timeZone: 'America/New_York' });
        const stages = { received: 0, preparing: 0, ready: 0, delivered: 0 };
        let thisYear = 0;
        const recent = [];
        for (const job of jobs) {
            const stage = donationPublicStage(job.stage, job.calendarDonation);
            stages[stage.key] += 1;
            const createdYear = job.createdAt
                ? new Date(job.createdAt).toLocaleString('en-US', { year: 'numeric', timeZone: 'America/New_York' })
                : '';
            if (createdYear === year) thisYear += 1;
            if (recent.length < 12) {
                recent.push({
                    bikeType: job.calendarDonation ? 'Bike' : publicDonationBikeType(job.bikeModel),
                    stage: stage.label,
                    stageKey: stage.key,
                    when: donationMonthLabel(job.createdAt),
                });
            }
        }
        res.json({
            bikes: jobs.length,
            donors: donorCount,
            thisYear,
            year: Number(year),
            stages,
            recent,
        });
    } catch (err) {
        res.status(500).json({ error: 'Could not load the donation tracker.' });
    }
});

// GET /api/public/repair-status?code=WC-XXXX (or Work Order Tag #)
// Returns privacy-safe repair status only (first name only, no phone/email/address/internal notes)
app.get('/api/public/repair-status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip;
    if (statusLookupRateLimited(ip)) {
        return res.status(429).json({ error: 'Too many status checks. Please wait a few minutes or text 859-423-1806.' });
    }

    const rawCode = String(req.query.code || '').trim().replace(/^#/, '');
    if (!rawCode || rawCode.length < 3 || rawCode.length > 40) {
        return res.status(400).json({ error: 'Please enter a valid work-order or tracking code (e.g. WC-7K3M).' });
    }

    const upper = rawCode.toUpperCase();
    const candidates = [upper];
    if (/^[A-Z0-9]{4}$/.test(upper)) candidates.push(`WC-${upper}`);
    if (/^WC[A-Z0-9]{4}$/.test(upper)) candidates.push(`WC-${upper.slice(2)}`);

    try {
        let job = null;
        for (const c of candidates) {
            const candidateJob = workshopDb.prepare('SELECT * FROM jobs WHERE UPPER(trackingCode) = ? LIMIT 1').get(c);
            if (candidateJob && VALID_REPAIR_STAGES.has(candidateJob.stage)) {
                job = { ...candidateJob, stage: normalizeRepairStage(candidateJob.stage) };
                break;
            }
        }

        let matchedWo = null;
        if (!job) {
            // Fallback: check work_orders by header.woTag (case-insensitive)
            const woRows = workshopDb.prepare('SELECT * FROM work_orders ORDER BY updatedAt DESC, id DESC LIMIT 200').all();
            for (const row of woRows) {
                try {
                    const parsed = JSON.parse(row.data || '{}');
                    const tag = String(parsed?.header?.woTag || '').trim().replace(/^#/, '').toUpperCase();
                    if (tag && candidates.includes(tag)) {
                        matchedWo = row;
                        break;
                    }
                } catch (_) {}
            }
            if (matchedWo) {
                if (matchedWo.jobId) {
                    job = workshopDb.prepare('SELECT * FROM jobs WHERE id = ?').get(matchedWo.jobId);
                }
                if (!job && matchedWo.customerId) {
                    job = workshopDb.prepare('SELECT * FROM jobs WHERE customerId = ? ORDER BY updatedAt DESC, id DESC LIMIT 1')
                        .get(matchedWo.customerId);
                }
            }
        }

        if (!job && !matchedWo) {
            return res.status(404).json({
                error: 'No repair found for that code. Double-check your confirmation email/tag or call/text 859-423-1806.'
            });
        }

        const customerId = job ? job.customerId : matchedWo.customerId;
        const customer = customerId
            ? workshopDb.prepare('SELECT firstName FROM customers WHERE id = ?').get(customerId)
            : null;

        // Find linked booking (for scheduled drop-off date/window)
        const booking = job
            ? workshopDb.prepare('SELECT date, dropWindow, items, estimate, needsQuote FROM bookings WHERE jobId = ? ORDER BY id DESC LIMIT 1').get(job.id)
            : null;

        // Find linked inspection work order: prefer explicit jobId match, then fall back to unlinked customer work order
        if (!matchedWo && job) {
            matchedWo = workshopDb.prepare(
                'SELECT * FROM work_orders WHERE jobId = ? ORDER BY updatedAt DESC, id DESC LIMIT 1'
            ).get(job.id);
            if (!matchedWo && job.customerId) {
                matchedWo = workshopDb.prepare(
                    'SELECT * FROM work_orders WHERE customerId = ? AND (jobId IS NULL OR jobId = 0) ORDER BY updatedAt DESC, id DESC LIMIT 1'
                ).get(job.customerId);
            }
        }

        const inspectionProgress = summarizeWorkOrderProgress(matchedWo);
        const woData = matchedWo ? hydrateWorkOrder(matchedWo).data : null;

        let bookingItems = [];
        if (booking && booking.items) {
            try { bookingItems = JSON.parse(booking.items).map(i => i.qty > 1 ? `${i.name} ×${i.qty}` : i.name); }
            catch (_) {}
        }

        const effectiveStage = job
            ? normalizeRepairStage(job.stage || 'In the shop')
            : (woData?.dateCompleted ? 'Waiting for pickup/deliver' : 'Service');

        const latestUpdatedAt = [job?.updatedAt, matchedWo?.updatedAt]
            .filter(Boolean)
            .sort()
            .pop() || job?.createdAt || matchedWo?.createdAt || null;

        res.json({
            trackingCode: job?.trackingCode || woData?.header?.woTag || upper,
            customerFirstName: customer?.firstName ? String(customer.firstName).trim() : (woData?.header?.customer ? String(woData.header.customer).trim().split(/\s+/)[0] : ''),
            bikeModel: (job?.bikeModel || woData?.header?.bike || 'Your Bike').trim(),
            serviceTitle: (job?.title || (woData ? `${WORK_ORDER_TEMPLATES[matchedWo.edition]?.editionLabel || ''} Tune-Up / Inspection`.trim() : 'Workshop Service')).trim(),
            stage: effectiveStage,
            publicNote: (job?.publicNote || '').trim(),
            estimatedReady: (job?.estimatedReady || '').trim(),
            estimatedCost: job?.estimatedCost ? String(job.estimatedCost).trim() : '',
            bookingItems,
            dropOffDate: booking?.date ? bookingDateLabel(booking.date) : '',
            dropOffWindow: booking?.dropWindow ? (BOOKING_WINDOW_LABELS[booking.dropWindow] || '') : '',
            inspectionProgress,
            createdAt: job?.createdAt || matchedWo?.createdAt || null,
            updatedAt: latestUpdatedAt,
        });
    } catch (err) {
        console.error('Repair status lookup error:', err.message);
        res.status(500).json({ error: 'Unable to check repair status right now. Please call or text 859-423-1806.' });
    }
});

// ─── Blog Comments ─────────────────────────────────────────────────────────────

// GET /api/comments?post=slug — public, returns approved comments
app.get('/api/comments', (req, res) => {
    const { post } = req.query;
    if (!post) return res.status(400).json({ error: 'post slug required' });
    try {
        const rows = workshopDb.prepare(
            `SELECT id, author_name, author_website, body, created_at FROM blog_comments WHERE post_slug=? AND status='approved' ORDER BY created_at ASC`
        ).all(post.trim());
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/comments — public, submit a new comment (goes to pending)
app.post('/api/comments', (req, res) => {
    const { post_slug, author_name, author_website, body, hp } = req.body;

    // Honeypot — bots fill this hidden field
    if (hp && hp.trim() !== '') return res.json({ success: true });

    if (!post_slug || !author_name?.trim() || !body?.trim()) {
        return res.status(400).json({ error: 'post_slug, author_name, and body are required.' });
    }
    if (author_name.length > 100 || body.length > 5000) {
        return res.status(400).json({ error: 'Input too long.' });
    }

    const now = new Date().toISOString();
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress;

    try {
        const info = workshopDb.prepare(
            `INSERT INTO blog_comments (post_slug, author_name, author_website, body, status, ip, created_at) VALUES (?,?,?,?,?,?,?)`
        ).run(post_slug.trim(), author_name.trim(), author_website?.trim() || null, body.trim(), 'pending', ip, now);

        const commentId = info.lastInsertRowid;

        if (transporter) {
            const approveToken = generateCommentToken(commentId, 'approve');
            const deleteToken = generateCommentToken(commentId, 'delete');
            const proto = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http');
            const host = req.headers.host || 'weeecycle.net';
            const approveUrl = `${proto}://${host}/api/admin/comments/${commentId}/approve?token=${approveToken}`;
            const deleteUrl = `${proto}://${host}/api/admin/comments/${commentId}/delete?token=${deleteToken}`;

            transporter.sendMail({
                from: process.env.SMTP_FROM || '"Weeecycle" <steve@weeecycle.net>',
                to: process.env.ADMIN_EMAIL || process.env.SMTP_USER,
                subject: `New Comment on "${post_slug}" — Weeecycle`,
                html: `
                    <div style="font-family:sans-serif;max-width:600px;margin:0 auto;">
                        <div style="background:#FF8000;padding:20px;border-radius:8px 8px 0 0;">
                            <h2 style="color:#fff;margin:0;font-size:18px;">New Blog Comment</h2>
                        </div>
                        <div style="background:#fff;padding:24px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;">
                            <p style="margin:0 0 8px 0;"><strong>Post:</strong> ${post_slug}</p>
                            <p style="margin:0 0 8px 0;"><strong>From:</strong> ${author_name}${author_website ? ` — <a href="${author_website}">${author_website}</a>` : ''}</p>
                            <blockquote style="border-left:4px solid #FF8000;margin:12px 0;padding:10px 16px;background:#f8fafc;border-radius:0 4px 4px 0;color:#374151;">${body.replace(/\n/g, '<br>')}</blockquote>
                            <div style="margin-top:20px;">
                                <a href="${approveUrl}" style="background:#16a34a;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:bold;display:inline-block;margin-right:10px;">✓ Approve</a>
                                <a href="${deleteUrl}" style="background:#dc2626;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:bold;display:inline-block;">✗ Delete</a>
                            </div>
                        </div>
                    </div>
                `
            }, (err) => { if (err) console.error('Comment notification email failed:', err); });
        }

        res.json({ success: true, pending: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/comments/:id/approve?token=X — one-click approve from email
app.get('/api/admin/comments/:id/approve', (req, res) => {
    const expected = generateCommentToken(req.params.id, 'approve');
    if (req.query.token !== expected) return res.status(403).send('<p>Invalid or expired link.</p>');
    try {
        workshopDb.prepare(`UPDATE blog_comments SET status='approved' WHERE id=?`).run(req.params.id);
        res.send('<p style="font-family:sans-serif;padding:20px;">Comment approved! <a href="/">Back to site</a></p>');
    } catch (err) { res.status(500).send('<p>Error: ' + err.message + '</p>'); }
});

// GET /api/admin/comments/:id/delete?token=X — one-click delete from email
app.get('/api/admin/comments/:id/delete', (req, res) => {
    const expected = generateCommentToken(req.params.id, 'delete');
    if (req.query.token !== expected) return res.status(403).send('<p>Invalid or expired link.</p>');
    try {
        workshopDb.prepare(`DELETE FROM blog_comments WHERE id=?`).run(req.params.id);
        res.send('<p style="font-family:sans-serif;padding:20px;">Comment deleted. <a href="/">Back to site</a></p>');
    } catch (err) { res.status(500).send('<p>Error: ' + err.message + '</p>'); }
});

// GET /api/admin/comments — list all comments (mechanic auth)
app.get('/api/admin/comments', requireMechanicAuth, (req, res) => {
    try {
        const rows = workshopDb.prepare(
            `SELECT * FROM blog_comments ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at DESC`
        ).all();
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── Google Calendar appointment sync ─────────────────────────────────────────
const CALENDAR_SYNC_START = '[Calendar booking]';
const CALENDAR_SYNC_END = '[/Calendar booking]';

function calendarPlainText(value) {
    return String(value || '')
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, n) => Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : '')
        .replace(/&amp;/gi, '&')
        .replace(/\r/g, '')
        .replace(/[\u2018\u2019]/g, "'");
}

function calendarClean(value, max = 4000) {
    return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max);
}

const CALENDAR_BASE_TITLE = /we{2,}cycle\s+bike\s+drop[- ]off(?:\s*,\s*pickup\s+or\s+donation|\s+or\s+pickup)/ig;

function parseCalendarBooking(event) {
    const title = calendarClean(event.title, 1000);
    const lines = calendarPlainText(event.description).split('\n');
    const fields = {};
    let current = null;
    const labels = [
        ['answer', /^what(?:'s| is) the issue(?:, or is this a donation)?\??/i],
        ['visit', /^(?:visit type|appointment type|booking type)(?:\s*\([^\n]*?\))?/i],
        ['firstName', /^first name/i],
        ['lastName', /^last name/i],
        ['name', /^(?:booked by|full name|name)/i],
        ['email', /^e-?mail(?: address)?/i],
        ['phone', /^(?:phone(?: number)?|telephone|mobile(?: number)?)/i],
        ['bike', /^bike type/i],
        ['stop', /^(?:reschedule|cancel|cancel appointment|reschedule appointment|additional notes)/i],
    ];

    for (const raw of lines) {
        const line = raw.replace(/\*\*/g, '').trim();
        let matched = false;
        for (const [key, re] of labels) {
            const m = line.match(re);
            if (!m) continue;
            let rest = line.slice(m[0].length);
            if (!/^\s*[:：]/.test(rest) && rest.trim() !== '') {
                const bareAllowed = /^(booked by|e-?mail(?: address)?|phone(?: number)?)$/i.test(m[0]) && /^\s/.test(rest);
                if (!bareAllowed) continue;
            }
            rest = rest.replace(/^\s*[:：]\s*/, '').trim();
            if (Object.prototype.hasOwnProperty.call(fields, key)) {
                current = null;
            } else {
                fields[key] = rest;
                current = key;
            }
            matched = true;
            break;
        }
        if (!matched && current) fields[current] += (fields[current] ? '\n' : '') + line;
    }
    for (const k of Object.keys(fields)) fields[k] = fields[k].trim();

    const emailMatch = String(fields.email || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    const email = calendarClean(emailMatch ? emailMatch[0] : event.email, 320).toLowerCase();
    const titleName = title.match(/\(([^()]*)\)\s*(?:\[(?:DONATION|REPAIR|PICKUP)\])?\s*$/i);
    let name = [fields.firstName, fields.lastName].filter(Boolean).join(' ');
    if (!name && fields.name) name = fields.name.split('\n')[0].replace(/\S+@\S+/g, '').trim();
    if (!name) name = calendarClean(event.name, 200);
    if (!name && titleName) name = titleName[1].trim();
    if (!name && email) name = email.split('@')[0];
    name = calendarClean(name.replace(/\s+/g, ' '), 200);

    const answer = calendarClean(fields.answer || '', 4000);
    const phoneRe = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}/;
    let phone = calendarClean((fields.phone || '').split('\n')[0], 50);
    if (!phone) {
        const m = (answer + '\n' + (fields.visit || '')).match(phoneRe);
        if (m) phone = m[0].trim();
    }
    return {
        title, name,
        email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '',
        phone, answer,
        visit: calendarClean(fields.visit || '', 500),
        bike: calendarClean(fields.bike || '', 200),
    };
}

function calendarDonationSignals(text) {
    let value = String(text || '').toLowerCase().replace(/[\u2018\u2019]/g, "'");
    let negated = false;
    const negatives = [
        /\b(?:not|isn't|is not|wasn't|no|never)\s+(?:(?:a|an|another|my|this|one)\s+)*(?:(?:bike|bicycle)\s+)?donat\w*/g,
        /\b(?:don't|do not|won't|will not|didn't|did not)\s+(?:(?:want|wish|plan|intend)\s+to\s+)?donat\w*/g,
        /\b(?:this|my)(?:\s+(?:bike|bicycle))?\s+(?:was|is)\s+donated\b/g,
        /\b(?:received|got|was given)\s+(?:a\s+)?donated\b/g,
    ];
    for (const re of negatives) value = value.replace(re, () => { negated = true; return ' '; });
    const positive = /\bdonat(?:e|es|ed|ing|ion|ions|or|ors)\b|\bgiv(?:e|ing)\s+(?:(?:my|this|a|an|the|old|unused)\s+)*(?:bike|bicycle)\s+away\b|\bgiv(?:e|ing)\s+away\b|\b(?:give|giving)\s+(?:you\s+)?(?:my|this)\s+(?:old\s+|unused\s+)?(?:bike|bicycle)\s+to\s+(?:you|jubilee)\b/;
    return { positive: positive.test(value), negated };
}

function leadingVisitKind(text) {
    const value = String(text || '').replace(/^[\s\-–—:]+/, '');
    if (/^donation\b/i.test(value)) return 'donation';
    if (/^pick[\s-]?up\b/i.test(value)) return 'pickup';
    if (/^repair\b/i.test(value)) return 'repair';
    return '';
}

function classifyCalendarBooking(p) {
    const markers = [...new Set([...p.title.matchAll(/\[(DONATION|REPAIR|PICKUP)\]/ig)].map(m => m[1].toLowerCase()))];
    if (markers.length === 1) return { kind: markers[0], review: '' };
    if (markers.length > 1) return { kind: 'review', review: 'Conflicting markers in the calendar title.' };

    // A leading REPAIR, PICKUP, or DONATION keyword is authoritative.
    const keyword = leadingVisitKind(p.visit) || leadingVisitKind(p.answer);
    if (keyword) return { kind: keyword, review: '' };

    let extraTitle = p.title.replace(CALENDAR_BASE_TITLE, ' ');
    extraTitle = extraTitle.replace(/\([^()]*\)\s*$/, ' ');
    if (p.name) extraTitle = extraTitle.split(p.name).join(' ');
    extraTitle = extraTitle.replace(/[()\[\]\-–—]/g, ' ').trim();

    const answer = p.answer.replace(/^[\s\-–—:]+/, '');
    const combined = [answer, extraTitle].filter(Boolean).join('\n');
    const signals = calendarDonationSignals(combined);

    if (signals.positive && !signals.negated) {
        const separateRepair = /\b(?:also|another|second|plus|my other)\b/i.test(combined)
            && /\b(?:repair|fix|tune[ -]?up|flat|brakes?)\b/i.test(combined)
            && /\b(?:repair my|fix my|my other|another bike.*(?:repair|fix)|(?:repair|fix).*another)\b/i.test(combined);
        const repairAndDonate = /\b(?:repair|fix)\s+(?:my|one)\b[\s\S]{0,100}\b(?:and|plus)\b[\s\S]{0,100}\bdonat/i.test(combined)
            || /\bdonat\w*[\s\S]{0,100}\b(?:and|plus)\b[\s\S]{0,40}\b(?:repair|fix)\s+(?:my|another|one)\b/i.test(combined);
        if (separateRepair || repairAndDonate) return { kind: 'review', review: 'Booking may include both a repair and a donation.' };
        const multiple = /\b(?:[2-9]|[1-9]\d+|two|three|four|five|six|several|multiple|a few|couple of)\s+(?:\w+\s+)?(?:bikes|bicycles)\b/i.test(combined);
        return { kind: 'donation', review: multiple ? 'Customer mentioned multiple bikes. One donated bike was recorded; check the count.' : '' };
    }

    if (signals.positive) return { kind: 'review', review: 'Unclear whether this booking is a repair or a donation.' };
    if (!signals.negated && /\b(?:jubilee|charity)\b/i.test(combined)) {
        return { kind: 'review', review: 'Booking may be related to a donation but is unclear.' };
    }
    if (!answer && !extraTitle) return { kind: 'review', review: 'No booking answer could be read. Check the calendar event.' };
    const pickupStart = /^(?:i\s+(?:am|'m|will|want to|need to|would like to)\s+|come\s+to\s+|coming\s+to\s+)?(?:pick[ -]?up|picking\s+up|collect(?:ing)?\s+(?:my|the|a)\s+bike)\b/i;
    if (pickupStart.test(answer) || pickupStart.test(extraTitle)) return { kind: 'pickup', review: '' };
    return { kind: 'repair', review: '' };
}

function calendarPhoneKey(phone) {
    let digits = String(phone || '').replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
    return digits.length >= 7 ? digits : '';
}

function findCalendarCustomer(p, linkedId) {
    if (linkedId) {
        const linked = workshopDb.prepare('SELECT * FROM customers WHERE id=?').get(linkedId);
        if (linked) return Number(linked.id);
    }
    const email = p.email || '';
    const now = new Date().toISOString();
    if (email) {
        const row = workshopDb.prepare("SELECT * FROM customers WHERE lower(trim(COALESCE(email,'')))=? ORDER BY id LIMIT 1").get(email);
        if (row) {
            if (!row.phone && p.phone) workshopDb.prepare('UPDATE customers SET phone=?, updatedAt=? WHERE id=?').run(p.phone, now, row.id);
            return Number(row.id);
        }
    }
    const phone = calendarPhoneKey(p.phone);
    if (phone) {
        const row = workshopDb.prepare('SELECT * FROM customers ORDER BY id').all()
            .filter(c => calendarPhoneKey(c.phone) === phone)
            .find(c => !email || !String(c.email || '').trim() || String(c.email).trim().toLowerCase() === email);
        if (row) {
            if (!row.email && email) workshopDb.prepare('UPDATE customers SET email=?, updatedAt=? WHERE id=?').run(email, now, row.id);
            return Number(row.id);
        }
    }
    const parts = (p.name || 'Calendar customer').split(/\s+/);
    const firstName = parts.shift() || 'Calendar customer';
    const lastName = parts.join(' ');
    return Number(workshopDb.prepare(
        "INSERT INTO customers (firstName,lastName,phone,email,address,city,state,zipCode,bikeDonor,createdAt,updatedAt) VALUES (?,?,?,?,'','','','',0,?,?)"
    ).run(firstName, lastName, p.phone || '', email || null, now, now).lastInsertRowid);
}

function calendarAppointmentLabel(iso) {
    return new Date(iso).toLocaleString('en-US', {
        timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
        year: 'numeric', hour: 'numeric', minute: '2-digit'
    }) + ' ET';
}

function calendarSafeJobText(text) {
    return String(text || '')
        .replace(/\[\/?Calendar booking\]/ig, '')
        .replace(/bike\s*donation/ig, 'donation of a cycle')
        .replace(/donat(?:e|ed)\s+a\s+bike/ig, 'offered a cycle')
        .replace(/jubilee-invoice-/ig, 'jubilee invoice ');
}

function calendarMergeNotes(existing, oldBlock, newBlock) {
    const notes = String(existing || '');
    if (oldBlock && notes.includes(oldBlock)) return notes.replace(oldBlock, () => newBlock);
    const start = notes.indexOf(CALENDAR_SYNC_START);
    const end = start >= 0 ? notes.indexOf(CALENDAR_SYNC_END, start) : -1;
    if (start >= 0 && end >= 0) return notes.slice(0, start) + newBlock + notes.slice(end + CALENDAR_SYNC_END.length);
    return [notes.trim(), newBlock].filter(Boolean).join('\n\n');
}

function calendarRequireSecret(req, res, next) {
    const expected = process.env.CALENDAR_SYNC_SECRET || '';
    if (!expected) return res.status(503).json({ error: 'Calendar sync is not configured.' });
    const supplied = req.get('X-Calendar-Sync-Secret') || '';
    const a = crypto.createHash('sha256').update(String(supplied)).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Unauthorized.' });
    if (!workshopDb) return res.status(503).json({ error: 'Database unavailable.' });
    next();
}

function calendarSaveMapping(m) {
    const cols = Object.keys(m);
    const sql = 'INSERT INTO calendar_bookings (' + cols.join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')'
        + ' ON CONFLICT(eventId) DO UPDATE SET ' + cols.filter(c => c !== 'eventId').map(c => c + '=excluded.' + c).join(',');
    workshopDb.prepare(sql).run(...cols.map(c => m[c] ?? null));
}

const CALENDAR_EXCLUDED_DONATION_SQL = `NOT EXISTS (
    SELECT 1 FROM calendar_bookings cb
    WHERE (cb.donationJobId = jobs.id OR cb.repairJobId = jobs.id)
      AND (cb.activeJobId IS NOT jobs.id OR cb.kind <> 'donation'
           OR (cb.status = 'cancelled' AND cb.retainedAfterCancel = 0))
)`;

function calendarRefreshDonor(customerId) {
    if (!customerId) return;
    const baseline = workshopDb.prepare('SELECT previouslyDonor FROM calendar_sync_donors WHERE customerId=?').get(customerId);
    if (!baseline) return;
    const active = workshopDb.prepare(
        "SELECT 1 FROM jobs WHERE customerId=? AND (lower(COALESCE(title,'')) LIKE '%bike donation%' OR lower(COALESCE(notes,'')) LIKE '%bike donation%') AND "
        + CALENDAR_EXCLUDED_DONATION_SQL + ' LIMIT 1'
    ).get(customerId);
    workshopDb.prepare('UPDATE customers SET bikeDonor=? WHERE id=?')
        .run(baseline.previouslyDonor || active ? 1 : 0, customerId);
}

function calendarSetBuildCancelled(buildId, cancelled, now) {
    if (!buildId) return;
    const b = workshopDb.prepare('SELECT * FROM builds WHERE id=?').get(buildId);
    if (!b) return;
    let name = String(b.name || '');
    if (cancelled && !name.startsWith('[Cancelled] ')) name = '[Cancelled] ' + name;
    if (!cancelled && name.startsWith('[Cancelled] ')) name = name.slice('[Cancelled] '.length);
    workshopDb.prepare('UPDATE builds SET name=?,donationCancelled=?,updatedAt=? WHERE id=?')
        .run(name, cancelled ? 1 : 0, now, buildId);
}

function calendarDeactivate(m, now, preserveProgress) {
    let retained = false;
    if (m.activeJobId) {
        const job = workshopDb.prepare('SELECT * FROM jobs WHERE id=?').get(m.activeJobId);
        if (job) {
            const progressed = m.kind === 'donation'
                ? job.stage !== 'Intake'
                : ['Inspection', 'Approval', 'Awaiting for parts', 'Service', 'Testing', 'Waiting for pickup', 'Waiting for pickup/deliver', 'Complete'].includes(job.stage);
            if (preserveProgress && progressed && job.stage !== 'Cancelled') {
                retained = true;
                m.reviewReason = 'Calendar appointment was cancelled after workshop work began. Check whether the bike is still here or should remain recorded.';
            } else if (job.stage !== 'Cancelled') {
                if (m.kind === 'donation') m.previousDonationStage = job.stage;
                else m.previousRepairStage = job.stage;
                workshopDb.prepare("UPDATE jobs SET stage='Cancelled',updatedAt=? WHERE id=?").run(now, job.id);
            }
        }
        if (m.kind === 'donation' && !retained) calendarSetBuildCancelled(m.buildId, true, now);
    }
    m.retainedAfterCancel = retained ? 1 : 0;
}

function calendarUpsertJob(m, kind, p, block, now, warnings) {
    const key = kind === 'donation' ? 'donationJobId' : 'repairJobId';
    const previousKey = kind === 'donation' ? 'previousDonationStage' : 'previousRepairStage';
    let id = m[key];
    if (id) {
        const job = workshopDb.prepare('SELECT * FROM jobs WHERE id=?').get(id);
        if (!job) {
            warnings.push('A linked workshop record was deleted manually and was not recreated.');
            return id;
        }
        const notes = calendarMergeNotes(job.notes, m.calendarBlock, block);
        let stage = job.stage;
        if (stage === 'Cancelled') stage = m[previousKey] || 'Intake';
        workshopDb.prepare('UPDATE jobs SET notes=?,stage=?,updatedAt=? WHERE id=?').run(notes, stage, now, id);
        m[previousKey] = null;
        return id;
    }
    const title = kind === 'donation' ? 'Bike Donation' : kind === 'pickup' ? 'Pickup booking' : 'Calendar repair booking';
    const bikeModel = kind === 'donation' ? 'Bike' : 'Customer Bike';
    id = Number(workshopDb.prepare(
        "INSERT INTO jobs (customerId,title,stage,bikeModel,estimatedCost,notes,createdAt,updatedAt) VALUES (?,?, 'Intake',?,'',?,?,?)"
    ).run(m.customerId, title, bikeModel, block, now, now).lastInsertRowid);
    if (kind === 'repair' || kind === 'pickup') {
        workshopDb.prepare('UPDATE jobs SET trackingCode=? WHERE id=?').run(generateJobTrackingCode(), id);
    }
    m[key] = id;
    return id;
}

function calendarUpsertBuild(m, block, now, warnings) {
    if (m.buildId) {
        const b = workshopDb.prepare('SELECT * FROM builds WHERE id=?').get(m.buildId);
        if (!b) {
            warnings.push('The linked build was deleted manually and was not recreated.');
            return;
        }
        workshopDb.prepare('UPDATE builds SET description=?,isDonated=1,updatedAt=? WHERE id=?')
            .run(calendarMergeNotes(b.description, m.calendarBlock, block), now, m.buildId);
        calendarSetBuildCancelled(m.buildId, false, now);
        return;
    }
    const id = Number(workshopDb.prepare(
        'INSERT INTO builds (name,description,customerId,createdAt,updatedAt,isDonated,donationCancelled) VALUES (?,?,?,?,?,1,0)'
    ).run('Donated bike', block, m.customerId, now, now).lastInsertRowid);
    workshopDb.prepare('UPDATE builds SET name=? WHERE id=?').run('Donated bike #' + id, id);
    const insert = workshopDb.prepare(
        "INSERT INTO components (buildId,type,name,imageUrls,price,description,notes,sourceUrl,status) VALUES (?,?,'Stock / Existing','[]','0.00','','','','installed')"
    );
    for (const type of BUILD_COMPONENT_TYPES) insert.run(id, type);
    m.buildId = id;
}

app.get('/api/calendar-sync/known', calendarRequireSecret, (_req, res) => {
    try {
        const rows = workshopDb.prepare('SELECT eventId,status FROM calendar_bookings').all();
        res.json({ events: rows });
    } catch (err) {
        console.error('Calendar sync lookup failed:', err.message);
        res.status(500).json({ error: 'Calendar sync lookup failed.' });
    }
});

app.post('/api/calendar-sync', calendarRequireSecret, (req, res) => {
    const e = req.body || {};
    if (typeof e.eventId !== 'string' || !/^[A-Za-z0-9_@.-]{1,1024}$/.test(e.eventId)
        || !['confirmed', 'tentative', 'cancelled'].includes(e.status)) {
        return res.status(400).json({ error: 'Invalid calendar event.' });
    }
    const cancelled = e.status === 'cancelled';
    let start = null, end = null;
    if (!cancelled) {
        start = Date.parse(e.start);
        end = Date.parse(e.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start
            || typeof e.title !== 'string' || (e.description != null && typeof e.description !== 'string')) {
            return res.status(400).json({ error: 'Invalid calendar booking details.' });
        }
    }
    for (const field of ['title', 'description', 'name', 'email', 'updated']) {
        if (e[field] != null && (typeof e[field] !== 'string' || e[field].length > 30000)) {
            return res.status(400).json({ error: 'Invalid calendar field: ' + field });
        }
    }
    const updated = e.updated ? Date.parse(e.updated) : 0;
    if (!Number.isFinite(updated)) return res.status(400).json({ error: 'Invalid updated timestamp.' });

    try {
        const result = workshopDb.transaction(() => {
            const existing = workshopDb.prepare('SELECT * FROM calendar_bookings WHERE eventId=?').get(e.eventId);
            const now = new Date().toISOString();
            if (existing && updated && existing.eventUpdated && updated < existing.eventUpdated) {
                return { result: 'stale' };
            }
            const m = existing ? { ...existing } : {
                eventId: e.eventId, customerId: null, kind: 'review', status: 'active',
                repairJobId: null, donationJobId: null, buildId: null, activeJobId: null,
                startAt: null, endAt: null, eventUpdated: 0, payloadHash: null,
                reviewReason: '', retainedAfterCancel: 0, calendarBlock: null,
                previousRepairStage: null, previousDonationStage: null,
                createdAt: now, updatedAt: now
            };

            if (cancelled) {
                if (existing && existing.status === 'cancelled') {
                    if (updated > existing.eventUpdated) {
                        workshopDb.prepare('UPDATE calendar_bookings SET eventUpdated=? WHERE eventId=?').run(updated, e.eventId);
                    }
                    return { result: 'unchanged', kind: m.kind };
                }
                m.reviewReason = '';
                calendarDeactivate(m, now, true);
                m.status = 'cancelled';
                m.eventUpdated = updated || m.eventUpdated;
                m.payloadHash = 'cancelled';
                m.updatedAt = now;
                calendarSaveMapping(m);
                calendarRefreshDonor(m.customerId);
                return { result: 'cancelled', kind: m.kind, retained: !!m.retainedAfterCancel };
            }

            const p = parseCalendarBooking(e);
            const classification = classifyCalendarBooking(p);
            const normalized = {
                kind: classification.kind, review: classification.review, p,
                start: new Date(start).toISOString(), end: new Date(end).toISOString()
            };
            const hash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
            if (existing && existing.status === 'active' && existing.payloadHash === hash) {
                if (updated > existing.eventUpdated) {
                    workshopDb.prepare('UPDATE calendar_bookings SET eventUpdated=? WHERE eventId=?').run(updated, e.eventId);
                }
                return { result: 'unchanged', kind: m.kind };
            }

            const warnings = classification.review ? [classification.review] : [];
            if (existing && existing.activeJobId && existing.kind !== classification.kind
                && (existing.status === 'active' || existing.retainedAfterCancel)) {
                calendarDeactivate(m, now, false);
            }

            m.retainedAfterCancel = 0;
            m.customerId = findCalendarCustomer(p, m.customerId);
            const block = [
                CALENDAR_SYNC_START,
                'Google Calendar intake.',
                'Appointment: ' + calendarAppointmentLabel(normalized.start),
                classification.kind === 'donation' ? 'Type: Donation' : 'Type: ' + classification.kind,
                'Issue described: ' + calendarSafeJobText(p.answer || p.visit || 'Not provided'),
                CALENDAR_SYNC_END
            ].join('\n');

            m.activeJobId = null;
            if (classification.kind === 'repair') {
                m.activeJobId = calendarUpsertJob(m, 'repair', p, block, now, warnings);
            } else if (classification.kind === 'donation') {
                workshopDb.prepare(
                    "INSERT OR IGNORE INTO calendar_sync_donors (customerId,previouslyDonor) SELECT id,COALESCE(bikeDonor,0) FROM customers WHERE id=?"
                ).run(m.customerId);
                m.activeJobId = calendarUpsertJob(m, 'donation', p, block, now, warnings);
                calendarUpsertBuild(m, block, now, warnings);
            } else if (classification.kind === 'pickup') {
                m.activeJobId = calendarUpsertJob(m, 'pickup', p, block, now, warnings);
            }

            m.kind = classification.kind;
            m.status = 'active';
            m.startAt = normalized.start;
            m.endAt = normalized.end;
            m.eventUpdated = updated || m.eventUpdated;
            m.payloadHash = hash;
            m.calendarBlock = block;
            m.reviewReason = [...new Set(warnings)].join(' ');
            m.updatedAt = now;
            calendarSaveMapping(m);
            calendarRefreshDonor(m.customerId);
            return {
                result: existing ? 'updated' : 'created',
                kind: m.kind,
                customerId: m.customerId,
                jobId: m.activeJobId,
                buildId: m.kind === 'donation' ? m.buildId : null,
                needsReview: !!m.reviewReason
            };
        }).immediate();

        res.json({ ok: true, ...result });
    } catch (err) {
        console.error('Calendar sync failed:', err.message);
        res.status(500).json({ error: 'Calendar sync failed.' });
    }
});

app.get('/api/calendar-bookings', requireMechanicAuth, (_req, res) => {
    try {
        const rows = workshopDb.prepare(`
            SELECT cb.eventId, cb.kind, cb.status, cb.startAt, cb.endAt, cb.activeJobId,
                   cb.buildId, cb.reviewReason, cb.customerId,
                   c.firstName, c.lastName, j.stage
            FROM calendar_bookings cb
            LEFT JOIN customers c ON c.id=cb.customerId
            LEFT JOIN jobs j ON j.id=cb.activeJobId
            WHERE cb.customerId IS NOT NULL
            ORDER BY cb.startAt DESC
            LIMIT 200
        `).all();
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: 'Could not load calendar bookings.' });
    }
});

app.post('/api/calendar-bookings/:eventId/review', requireMechanicAuth, (req, res) => {
    try {
        workshopDb.prepare("UPDATE calendar_bookings SET reviewReason='' WHERE eventId=?").run(req.params.eventId);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'Could not update review.' });
    }
});

// Serve static files from root (for public site assets)
app.use(express.static(path.join(__dirname, '/')));

// Email Transporter Setup
let transporter;
if (process.env.RESEND_API_KEY) {
    // Resend sends over HTTPS, which works on hosts that block outbound SMTP ports (e.g. Railway)
    transporter = {
        sendMail: async ({ from, to, subject, html, text, replyTo, attachments = [] }) => {
            const response = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    from, to, subject, html, text, reply_to: replyTo,
                    attachments: attachments.map(a => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') }))
                }),
                signal: AbortSignal.timeout(20000)
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || `Resend responded with status ${response.status}`);
            return data;
        }
    };
    console.log('Resend email transporter configured.');
} else if (process.env.SMTP_HOST) {
    transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: process.env.SMTP_PORT || 465,
        secure: process.env.SMTP_PORT == 465,
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
        },
        // Fail fast instead of hanging when the host blocks outbound SMTP
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000
    });
    console.log('Nodemailer SMTP transporter configured for:', process.env.SMTP_USER);
} else {
    console.warn('Email credentials missing in .env. Email delivery will be disabled.');
}

// Helper to fetch/convert image URL to Buffer for PDFKit
async function fetchImageBuffer(url) {
    try {
        if (!url) return null;
        if (url.startsWith('data:image')) {
            const base64Data = url.replace(/^data:image\/\w+;base64,/, "");
            return Buffer.from(base64Data, 'base64');
        } else if (url.startsWith('http://') || url.startsWith('https://')) {
            const response = await fetch(url);
            if (!response.ok) return null;
            const arrayBuffer = await response.arrayBuffer();
            return Buffer.from(arrayBuffer);
        } else if (url.startsWith('/uploads/')) {
            const filePath = path.join(__dirname, 'bike-build-app', url);
            if (fs.existsSync(filePath)) {
                return fs.readFileSync(filePath);
            }
        }
    } catch (err) {
        console.error('Error fetching image for PDF:', err);
    }
    return null;
}

// POST /api/send-build-pdf
app.post('/api/send-build-pdf', requireMechanicAuth, async (req, res) => {
    const { customerEmail, buildName, totalPrice, components = [], extras = [], customMessage } = req.body;

    if (!customerEmail) {
        return res.status(400).json({ error: 'Customer email is required.' });
    }

    if (!transporter) {
        return res.status(500).json({ error: 'Email is not configured on the server.' });
    }

    try {
        console.log(`Generating PDF specification for build "${buildName}" to ${customerEmail}...`);

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        const buffers = [];

        doc.on('data', chunk => buffers.push(chunk));
        doc.on('end', async () => {
            const pdfBuffer = Buffer.concat(buffers);

            // Send Email
            const mailOptions = {
                from: process.env.SMTP_FROM || '"Weeecycle" <steve@weeecycle.net>',
                to: customerEmail,
                subject: `Your Custom Bike Build Specification: ${buildName || 'Weeecycle Build'}`,
                html: `
                    <div style="font-family: 'Inter', sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b; line-height: 1.6;">
                        <div style="background: #d97706; padding: 24px; text-align: center; border-radius: 8px 8px 0 0;">
                            <h1 style="color: #ffffff; margin: 0; font-size: 24px;">Weeecycle Custom Workshop</h1>
                        </div>
                        <div style="padding: 32px; background: #ffffff; border: 1px solid #e2e8f0; border-top: none; border-radius: 0 0 8px 8px;">
                            <h2 style="color: #0f172a; margin-top: 0;">Hello!</h2>
                            <p>Thank you for exploring a custom bike build with Weeecycle. We have completed the initial specification for your build: <strong>${buildName || 'Custom Build'}</strong>.</p>
                            ${customMessage ? `<div style="background: #f8fafc; border-left: 4px solid #d97706; padding: 16px; margin: 24px 0; border-radius: 4px;"><p style="margin: 0; font-style: italic;">"${customMessage}"</p></div>` : ''}
                            <p>Attached to this email is your complete, beautifully formatted PDF specification sheet containing all component choices, pricing details, mechanic notes, and photos.</p>
                            <div style="margin: 32px 0; padding: 20px; background: #f8fafc; border-radius: 8px; text-align: center;">
                                <span style="font-size: 14px; color: #64748b; text-transform: uppercase; letter-spacing: 1px; display: block; margin-bottom: 8px;">Estimated Total Investment</span>
                                <span style="font-size: 32px; font-weight: bold; color: #d97706;">$${parseFloat(totalPrice || 0).toFixed(2)}</span>
                            </div>
                            <p style="margin-bottom: 0;">If you have any questions or are ready to proceed with ordering, please reply directly to this email or reach out to us at the workshop.</p>
                            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 32px 0;" />
                            <p style="font-size: 14px; color: #64748b; margin: 0; text-align: center;">Weeecycle Workshop • Road & Gravel Specialists</p>
                        </div>
                    </div>
                `,
                attachments: [
                    {
                        filename: `${(buildName || 'Bike-Build').replace(/[^a-zA-Z0-9]/g, '_')}_Specification.pdf`,
                        content: pdfBuffer,
                        contentType: 'application/pdf'
                    }
                ]
            };

            console.log('Sending email with PDF attachment...');
            try {
                await transporter.sendMail(mailOptions);
                console.log('Email sent successfully to:', customerEmail);
                res.json({ success: true, message: 'PDF generated and sent successfully!' });
            } catch (err) {
                console.error('Email send failed:', err.message);
                const blocked = ['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNREFUSED'].includes(err.code);
                res.status(502).json({ error: blocked
                    ? 'Could not reach the email server — the host is blocking outbound email.'
                    : `Email could not be sent: ${err.message}` });
            }
        });

        // --- PDF STYLING & CONTENT ---
        const primaryColor = '#D97706';
        const newPage = (x = 50) => {
            doc.addPage();
            doc.rect(0, 0, doc.page.width, 16).fill(primaryColor);
            doc.x = x;
            doc.y = 50;
        };
        const textColor = '#1E293B';
        const mutedColor = '#64748B';
        const lineItemBg = '#F8FAFC';
        const borderColor = '#E2E8F0';

        // Top Accent Bar
        doc.rect(0, 0, doc.page.width, 16).fill(primaryColor);
        doc.moveDown(2);

        // Header Title
        doc.font('Helvetica-Bold').fontSize(26).fillColor(primaryColor).text('WEEECYCLE WORKSHOP', { align: 'left' });
        doc.font('Helvetica').fontSize(14).fillColor(mutedColor).text('CUSTOM BIKE BUILD SPECIFICATION', { align: 'left' });
        doc.moveDown(1);

        // Metadata Box
        doc.rect(50, doc.y, doc.page.width - 100, 80).fillAndStroke(lineItemBg, borderColor);
        const boxTop = doc.y + 15;
        
        doc.font('Helvetica-Bold').fontSize(16).fillColor(textColor).text(`Build: ${buildName || 'Custom Build'}`, 70, boxTop);
        doc.font('Helvetica').fontSize(12).fillColor(mutedColor).text(`Date: ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`, 70, boxTop + 25);
        
        // Price callout inside metadata box
        doc.font('Helvetica-Bold').fontSize(22).fillColor(primaryColor).text(`$${parseFloat(totalPrice || 0).toFixed(2)}`, 50, boxTop + 10, { align: 'right', width: doc.page.width - 140 });
        doc.font('Helvetica').fontSize(10).fillColor(mutedColor).text('Total Estimated Price', 50, boxTop + 35, { align: 'right', width: doc.page.width - 140 });
        
        doc.x = 50;
        doc.y = boxTop + 75;
        doc.moveDown(1);

        // Custom Message Section
        if (customMessage) {
            doc.font('Helvetica-Oblique').fontSize(12).fillColor(textColor).text(`"${customMessage}"`, { align: 'left' });
            doc.moveDown(1.5);
        }

        // Section Title: Components
        doc.font('Helvetica-Bold').fontSize(18).fillColor(primaryColor).text('COMPONENT SPECIFICATIONS');
        doc.moveDown(0.5);
        doc.rect(50, doc.y, doc.page.width - 100, 2).fill(primaryColor);
        doc.moveDown(1);

        // Filter valid components
        const validComponents = components.filter(c => c.name && c.name.trim() !== '');

        if (validComponents.length === 0) {
            doc.font('Helvetica').fontSize(12).fillColor(mutedColor).text('No components specified yet.');
            doc.moveDown(2);
        } else {
            for (const comp of validComponents) {
                // Check page break
                if (doc.y > doc.page.height - 180) {
                    newPage();
                    doc.font('Helvetica-Bold').fontSize(14).fillColor(primaryColor).text('COMPONENT SPECIFICATIONS (CONT.)');
                    doc.moveDown(1);
                }

                const currentY = doc.y;
                doc.rect(50, currentY, doc.page.width - 100, 24).fill('#E2E8F0');
                
                doc.font('Helvetica-Bold').fontSize(12).fillColor(textColor).text((comp.label || comp.type).toUpperCase(), 60, currentY + 6);
                const compPrice = parseFloat(comp.price || 0);
                if (compPrice > 0) {
                    doc.font('Helvetica-Bold').fontSize(12).fillColor(primaryColor).text(`$${compPrice.toFixed(2)}`, 50, currentY + 6, { align: 'right', width: doc.page.width - 120 });
                }

                doc.x = 60;
                doc.y = currentY + 32;

                doc.font('Helvetica-Bold').fontSize(14).fillColor(textColor).text(comp.name);
                doc.moveDown(0.25);

                if (comp.description) {
                    doc.font('Helvetica').fontSize(11).fillColor(textColor).text(comp.description);
                    doc.moveDown(0.25);
                }

                if (comp.notes) {
                    doc.font('Helvetica-Oblique').fontSize(10).fillColor(mutedColor).text(`Note: ${comp.notes}`);
                    doc.moveDown(0.25);
                }

                doc.moveDown(0.5);

                // Process Images
                if (comp.imageUrls && comp.imageUrls.length > 0) {
                    for (const imgUrl of comp.imageUrls) {
                        const imgBuffer = await fetchImageBuffer(imgUrl);
                        if (imgBuffer) {
                            try {
                                const img = doc.openImage(imgBuffer);
                                const maxW = 220;
                                const maxH = 160;
                                const scale = Math.min(maxW / img.width, maxH / img.height);
                                const renderedW = img.width * scale;
                                const renderedH = img.height * scale;

                                if (doc.y + renderedH > doc.page.height - 50) {
                                    newPage(60);
                                }

                                doc.image(img, doc.x, doc.y, { width: renderedW, height: renderedH });
                                doc.y += renderedH + 15;
                            } catch (imgErr) {
                                console.error('Error embedding image in PDFKit:', imgErr);
                            }
                        }
                    }
                }

                doc.x = 50;
                doc.moveDown(1);
            }
        }

        // Section Title: Extras & Accessories
        const validExtras = extras.filter(e => e.name && e.name.trim() !== '');
        if (validExtras.length > 0) {
            if (doc.y > doc.page.height - 180) {
                newPage();
            }

            doc.font('Helvetica-Bold').fontSize(18).fillColor(primaryColor).text('EXTRAS & ACCESSORIES');
            doc.moveDown(0.5);
            doc.rect(50, doc.y, doc.page.width - 100, 2).fill(primaryColor);
            doc.moveDown(1);

            for (const extra of validExtras) {
                if (doc.y > doc.page.height - 150) {
                    newPage();
                }

                const currentY = doc.y;
                doc.rect(50, currentY, doc.page.width - 100, 24).fill('#E2E8F0');
                
                doc.font('Helvetica-Bold').fontSize(12).fillColor(textColor).text(extra.name.toUpperCase(), 60, currentY + 6);
                const extraPrice = parseFloat(extra.price || 0);
                const extraQty = parseInt(extra.quantity || 1);
                if (extraPrice > 0) {
                    doc.font('Helvetica-Bold').fontSize(12).fillColor(primaryColor).text(`${extraQty} x $${extraPrice.toFixed(2)} = $${(extraPrice * extraQty).toFixed(2)}`, 50, currentY + 6, { align: 'right', width: doc.page.width - 120 });
                }

                doc.x = 60;
                doc.y = currentY + 32;

                if (extra.notes) {
                    doc.font('Helvetica-Oblique').fontSize(10).fillColor(mutedColor).text(`Note: ${extra.notes}`);
                    doc.moveDown(0.5);
                }

                if (extra.imageUrls && extra.imageUrls.length > 0) {
                    for (const imgUrl of extra.imageUrls) {
                        const imgBuffer = await fetchImageBuffer(imgUrl);
                        if (imgBuffer) {
                            try {
                                const img = doc.openImage(imgBuffer);
                                const maxW = 200;
                                const maxH = 140;
                                const scale = Math.min(maxW / img.width, maxH / img.height);
                                const renderedW = img.width * scale;
                                const renderedH = img.height * scale;

                                if (doc.y + renderedH > doc.page.height - 50) {
                                    newPage(60);
                                }

                                doc.image(img, doc.x, doc.y, { width: renderedW, height: renderedH });
                                doc.y += renderedH + 15;
                            } catch (imgErr) {
                                console.error('Error embedding extra image in PDFKit:', imgErr);
                            }
                        }
                    }
                }

                doc.x = 50;
                doc.moveDown(1);
            }
        }

        // Footer / Sign-off
        doc.moveDown(2);
        doc.font('Helvetica').fontSize(10).fillColor(mutedColor).text('Thank you for choosing Weeecycle Workshop. We look forward to building your dream bike!', { align: 'center' });
        
        doc.end();

    } catch (err) {
        console.error('Error generating PDF or sending email:', err);
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`Weeecycle API server running on port ${PORT}`);
});

