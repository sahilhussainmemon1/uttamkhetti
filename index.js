const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');
const nodemailer = require('nodemailer');
const session = require('express-session');
const multer = require('multer');
const fs = require('fs');
const moment = require('moment-timezone');
const fetch = require('node-fetch');
const {
  initWhatsApp,
  getClient,
  getStatus,
  getQr,
  logoutSession
} = require('./bot');

const app = express();
const PORT = 3000;

// Middleware to parse JSON
app.use(express.json());

// Serve static files from the "public" directory
app.use(express.static('public'));

// Simple route
app.get('/', (req, res) => {
    res.sendFile(__dirname + '/public/index.html');
});

const dbPath = path.join(__dirname, 'app.db');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to create or open database:', err.message);
    } else {
        console.log('Database is ready at', dbPath);
    }
    db.close();
});

app.post('/create-db', (req, res) => {
    const db = new sqlite3.Database(dbPath, (err) => {
        if (err) {
            return res.status(500).json({ message: 'Failed to create database', error: err.message });
        }
        db.close();
        res.json({ message: 'Database created successfully', dbPath });
    });
});

// Automatically create users table if it doesn't exist on server start
const dbAuto = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database:', err.message);
    } else {
        const createTableSql = `
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                full_name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE,
                phone_number TEXT,
                role TEXT,
                password TEXT NOT NULL,
                verification_otp TEXT
            )
        `;
        dbAuto.run(createTableSql, (err) => {
            if (err) {
                console.error('Failed to create users table:', err.message);
            } else {
                console.log('Users table is ready.');
            }
            dbAuto.close();
        });
    }
});

const ensureSuperAdmin = async () => {
    const db = new sqlite3.Database(dbPath);
    const email = 'farazhassansoomro1@gmail.com';
    const password = '03133234733';
    const fullName = 'Super Admin';
    const phoneNumber = '03133234733';
    const role = 'super_admin';

    db.get('SELECT * FROM users WHERE email = ?', [email], async (err, row) => {
        if (err) {
            console.error('Error checking for super admin:', err.message);
            db.close();
            return;
        }
        if (!row) {
            try {
                const hashedPassword = await bcrypt.hash(password, 10);
                db.run(
                    `INSERT INTO users (full_name, email, phone_number, role, password) VALUES (?, ?, ?, ?, ?)`,
                    [fullName, email, phoneNumber, role, hashedPassword],
                    (err) => {
                        if (err) {
                            console.error('Failed to create super admin:', err.message);
                        } else {
                            console.log('Super admin user created.');
                        }
                        db.close();
                    }
                );
            } catch (hashErr) {
                console.error('Error hashing password:', hashErr.message);
                db.close();
            }
        } else {
            db.close();
            console.log('Super admin already exists.');
        }
    });
};

ensureSuperAdmin();


// In-memory store for OTPs (for demo; use DB or cache in production)
const otpStore = {};

// Nodemailer transporter
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: 'uttamkhetipk1@gmail.com',
        pass: 'evfuzmdjovagwlky'
    }
});

// Route to request OTP for signup (sends to email and optionally WhatsApp)
app.post('/signup/request-otp', (req, res) => {
    const { email, whatsapp_number } = req.body;
    if (!email) return res.status(400).json({ message: 'Email is required' });

    // Generate 6-digit OTP and store in memory for 10 minutes
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    otpStore[email] = otp;
    setTimeout(() => {
        if (otpStore[email] === otp) delete otpStore[email];
    }, 10 * 60 * 1000); // 10 minutes

    const mailOptions = {
        from: 'uttamkhetipk1@gmail.com',
        to: email,
        subject: 'Your OTP for Signup',
        text: `Your OTP is: ${otp}. It will expire in 10 minutes.`
    };

    // wrap transporter.sendMail in a promise
    const emailPromise = new Promise((resolve, reject) => {
        transporter.sendMail(mailOptions, (error, info) => {
            if (error) return reject(error);
            resolve(info);
        });
    });

    // prepare WhatsApp send if number provided
    let whatsappPromise = Promise.resolve({ skipped: true });
    if (whatsapp_number) {
        const client = getClient();
        const chatId = formatPhoneForWhatsApp(whatsapp_number);
        const waText = `Your verification code is ${otp}. It will expire in 10 minutes.`;
        if (client && chatId) {
            whatsappPromise = client.sendMessage(chatId, waText);
        } else {
            whatsappPromise = Promise.resolve({ skipped: true, reason: 'WhatsApp client unavailable or invalid phone' });
        }
    }

    // execute both (email required, whatsapp optional)
    Promise.allSettled([emailPromise, whatsappPromise])
        .then(results => {
            const emailResult = results[0];
            const waResult = results[1];

            const response = { otpSentToEmail: false, otpSentToWhatsApp: false };

            if (emailResult && emailResult.status === 'fulfilled') {
                response.otpSentToEmail = true;
            } else if (emailResult && emailResult.status === 'rejected') {
                response.emailError = emailResult.reason && emailResult.reason.message ? emailResult.reason.message : String(emailResult.reason);
            }

            if (whatsapp_number) {
                if (waResult && waResult.status === 'fulfilled') {
                    response.otpSentToWhatsApp = true;
                } else if (waResult && waResult.status === 'rejected') {
                    response.whatsappError = waResult.reason && waResult.reason.message ? waResult.reason.message : String(waResult.reason);
                } else if (waResult && waResult.value && waResult.value.skipped) {
                    response.whatsappSkipped = waResult.value.reason || true;
                }
            }

            // Decide status code: if email failed, return 500 (email is primary). Otherwise 200.
            if (!response.otpSentToEmail) {
                return res.status(500).json({ message: 'Failed to send OTP via email', details: response });
            }
            res.json({ message: 'OTP sent', details: response });
        })
        .catch(err => {
            // fallback
            res.status(500).json({ message: 'Unexpected error sending OTP', error: err.message || String(err) });
        });
});

// Route to confirm OTP and register user
app.post('/signup/confirm', async (req, res) => {
    const { full_name, email, phone_number, password, otp } = req.body;
    if (!full_name || !email || !password || !otp) {
        return res.status(400).json({ message: 'Missing required fields' });
    }

    // Check OTP
    if (otpStore[email] !== otp) {
        return res.status(400).json({ message: 'Invalid or expired OTP' });
    }

    // Remove OTP after use
    delete otpStore[email];

    // Hash password
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        const db = new sqlite3.Database(dbPath);

        db.run(
            `INSERT INTO users (full_name, email, phone_number, role, password) VALUES (?, ?, ?, ?, ?)`,
            [full_name, email, phone_number || '', 'user', hashedPassword],
            function (err) {
                db.close();
                if (err) {
                    if (err.message.includes('UNIQUE constraint failed')) {
                        return res.status(409).json({ message: 'Email already registered' });
                    }
                    return res.status(500).json({ message: 'Failed to register user', error: err.message });
                }
                res.json({ message: 'User registered successfully', userId: this.lastID });
            }
        );
    } catch (err) {
        res.status(500).json({ message: 'Error hashing password', error: err.message });
    }
});

// Session middleware
app.use(session({
    secret: 'your_secret_key',
    resave: false,
    saveUninitialized: true,
    cookie: { secure: false } // Set to true if using HTTPS
}));

// Route to get the full name of the logged-in user
app.get('/user-fullname', (req, res) => {
    if (!req.session.user || !req.session.user.id) {
        return res.status(401).json({ message: 'Not authenticated' });
    }
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT full_name FROM users WHERE id = ?', [req.session.user.id], (err, row) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            return res.status(404).json({ message: 'User not found' });
        }
        res.json({ full_name: row.full_name });
    }); 
});

// WhatsApp OTP signup/login (creates user if needed, sets session on confirm)
app.post('/signup/request-otp-whatsapp', async (req, res) => {
    const { full_name, whatsapp_number } = req.body || {};
    if (!whatsapp_number) return res.status(400).json({ message: 'whatsapp_number is required' });

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes

    const db = new sqlite3.Database(dbPath);
    try {
        db.get('SELECT * FROM users WHERE phone_number = ?', [whatsapp_number], async (err, existing) => {
            if (err) {
                db.close();
                return res.status(500).json({ message: 'Database error', error: err.message });
            }

            const client = getClient();
            const chatId = formatPhoneForWhatsApp(whatsapp_number);
            const messageText = `Your verification code is ${otp}. It will expire in 10 minutes.`;

            if (existing) {
                db.run('UPDATE users SET verification_otp = ?, otp_expiration = ? WHERE id = ?', [otp, otpExpiry, existing.id], function (uErr) {
                    if (uErr) {
                        db.close();
                        return res.status(500).json({ message: 'Could not save OTP', error: uErr.message });
                    }

                    if (!client || !chatId) {
                        db.close();
                        return res.status(200).json({ message: 'OTP stored; WhatsApp unavailable or invalid phone', userExists: true });
                    }

                    client.sendMessage(chatId, messageText)
                        .then(() => { db.close(); res.json({ message: 'OTP sent via WhatsApp', userExists: true }); })
                        .catch(sendErr => { db.close(); res.status(500).json({ message: 'Failed to send OTP', error: sendErr.message }); });
                });
            } else {
                const digits = whatsapp_number.replace(/\D/g, '');
                const syntheticEmail = `wa_${digits}@noemail.local`;
                const randomPwd = Math.random().toString(36).slice(2);
                const hashed = await bcrypt.hash(randomPwd, 10);

                const insert = `INSERT INTO users (full_name, email, phone_number, role, password, verification_otp, otp_expiration, status)
                                                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
                db.run(insert, [full_name || '', syntheticEmail, whatsapp_number, 'user', hashed, otp, otpExpiry, 'active'], function (insErr) {
                    if (insErr) {
                        db.close();
                        return res.status(500).json({ message: 'Failed to create user', error: insErr.message });
                    }

                    const newUserId = this.lastID;
                    if (!client || !chatId) {
                        db.close();
                        return res.status(201).json({ message: 'User created and OTP stored; WhatsApp unavailable or invalid phone', userExists: false, userId: newUserId });
                    }

                    client.sendMessage(chatId, messageText)
                        .then(() => { db.close(); res.status(201).json({ message: 'User created and OTP sent via WhatsApp', userExists: false, userId: newUserId }); })
                        .catch(sendErr => { db.close(); res.status(500).json({ message: 'User created but failed to send OTP', error: sendErr.message, userId: newUserId }); });
                });
            }
        });
    } catch (ex) {
        db.close();
        res.status(500).json({ message: 'Unexpected error', error: ex.message });
    }
});

// Confirm WhatsApp OTP and finalize signup/login
app.post('/signup/confirm-whatsapp', (req, res) => {
    const { whatsapp_number, otp } = req.body || {};
    if (!whatsapp_number || !otp) return res.status(400).json({ message: 'whatsapp_number and otp are required' });

    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM users WHERE phone_number = ?', [whatsapp_number], (err, user) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error', error: err.message }); }
        if (!user) { db.close(); return res.status(404).json({ message: 'User not found' }); }

        if (!user.verification_otp || !user.otp_expiration) {
            db.close();
            return res.status(400).json({ message: 'No OTP requested or it has already been used' });
        }

        const now = new Date();
        const expiry = new Date(user.otp_expiration);
        if (now > expiry) { db.close(); return res.status(400).json({ message: 'OTP expired' }); }
        if (String(user.verification_otp) !== String(otp)) { db.close(); return res.status(400).json({ message: 'Invalid OTP' }); }

        db.run('UPDATE users SET verification_otp = NULL, otp_expiration = NULL WHERE id = ?', [user.id], function (uErr) {
            if (uErr) { db.close(); return res.status(500).json({ message: 'Failed to verify', error: uErr.message }); }

            db.get('SELECT id, full_name, phone_number, role, email, status FROM users WHERE id = ?', [user.id], (gErr, fresh) => {
                db.close();
                if (gErr) return res.status(500).json({ message: 'Database error', error: gErr.message });

                // establish session
                req.session.user = {
                    id: fresh.id,
                    phone: fresh.phone_number,
                    role: fresh.role || 'user'
                };

                const needsProfileCompletion = !fresh.full_name || String(fresh.full_name).trim() === '';
                res.json({
                    message: 'Phone verified and logged in',
                    user: {
                        id: fresh.id,
                        full_name: fresh.full_name,
                        phone_number: fresh.phone_number,
                        email: fresh.email,
                        role: fresh.role
                    },
                    needsProfileCompletion
                });
            });
        });
    });
});

// Update profile for logged-in user
app.post('/user/update-profile', (req, res) => {
    if (!req.session || !req.session.user || !req.session.user.id) {
        return res.status(401).json({ message: 'Authentication required' });
    }

    const { full_name } = req.body || {};
    if (!full_name || typeof full_name !== 'string') return res.status(400).json({ message: 'full_name is required' });

    const name = full_name.trim();
    if (name.length < 2 || name.length > 100) return res.status(400).json({ message: 'full_name must be between 2 and 100 characters' });

    const db = new sqlite3.Database(dbPath);
    db.run('UPDATE users SET full_name = ? WHERE id = ?', [name, req.session.user.id], function (err) {
        if (err) { db.close(); return res.status(500).json({ message: 'Failed to update profile', error: err.message }); }

        db.get('SELECT id, full_name, email, phone_number, role FROM users WHERE id = ?', [req.session.user.id], (gErr, row) => {
            db.close();
            if (gErr) return res.status(500).json({ message: 'Could not fetch updated profile', error: gErr.message });
            res.json({ message: 'Profile updated', user: row });
        });
    });
});

// Login route
app.post('/login', (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
        return res.status(400).json({ message: 'Email and password are required' });
    }

    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM users WHERE email = ?', [email], async (err, user) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!user) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }
        const match = await bcrypt.compare(password, user.password);
        if (!match) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        // Set session
        req.session.user = {
            id: user.id,
            phone: user.phone_number,
            role: user.role
        };

        // Redirect based on role
        if (user.role === 'user') {
            return res.json({ redirect: '/index.html' });
        } else if (user.role === 'driver') {
            return res.json({ redirect: '/deliveryman/index.html' });
        } else {
            return res.json({ redirect: '/management/index.html' });
        }
    });
});

// Logout route
app.post('/logout', (req, res) => {
    req.session.destroy(() => {
        res.json({ message: 'Logged out' });
    });
});


app.post('/reset-password/request-otp', (req, res) => {
    const { email, phone_number, whatsapp_number } = req.body;

    // Require at least one contact method
    if (!email && !phone_number && !whatsapp_number) {
        return res.status(400).json({ message: 'Provide either email or a phone/WhatsApp number' });
    }

    // Generate 6-digit OTP and expiration (10 minutes)
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiration = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const db = new sqlite3.Database(dbPath);

    // Helper to update OTP on the found user record (by id)
    const storeOtpAndRespond = (user) => {
        if (!user) {
            db.close();
            return res.status(404).json({ message: 'User not found' });
        }

        db.run(
            'UPDATE users SET verification_otp = ?, otp_expiration = ? WHERE id = ?',
            [otp, otpExpiration, user.id],
            (updateErr) => {
                if (updateErr) {
                    db.close();
                    return res.status(500).json({ message: 'Failed to store OTP', error: updateErr.message });
                }

                // Prepare email promise only if email was provided in request
                let emailPromise = Promise.resolve({ skipped: true });
                if (email) {
                    const targetEmail = email;
                    const mailOptions = {
                        from: 'uttamkhetipk1@gmail.com',
                        to: targetEmail,
                        subject: 'Your OTP for Password Reset',
                        text: `Your OTP for password reset is: ${otp}. It will expire in 10 minutes.`
                    };
                    emailPromise = new Promise((resolve, reject) => {
                        transporter.sendMail(mailOptions, (error, info) => {
                            if (error) return reject(error);
                            resolve(info);
                        });
                    });
                }

                // Prepare WhatsApp promise if any phone provided (whatsapp_number param, phone_number param, or user's stored number)
                const phone = (whatsapp_number || phone_number || user.phone_number || '').toString().trim();
                let whatsappPromise = Promise.resolve({ skipped: true });
                if (phone) {
                    const client = getClient();
                    const chatId = formatPhoneForWhatsApp(phone);
                    const waText = `Your OTP for password reset is: ${otp}. It will expire in 10 minutes.`;
                    if (client && chatId) {
                        whatsappPromise = client.sendMessage(chatId, waText);
                    } else {
                        whatsappPromise = Promise.resolve({ skipped: true, reason: 'WhatsApp client unavailable or invalid phone' });
                    }
                }

                // Execute send operations. If email was not provided, we still run the whatsappPromise only.
                Promise.allSettled([emailPromise, whatsappPromise])
                    .then(results => {
                        db.close();
                        const emailResult = results[0];
                        const waResult = results[1];

                        const response = { otpStored: true, sentToEmail: false, sentToPhone: false };

                        if (email) {
                            if (emailResult && emailResult.status === 'fulfilled') {
                                response.sentToEmail = true;
                            } else {
                                response.emailError = emailResult && emailResult.reason ? (emailResult.reason.message || String(emailResult.reason)) : 'Unknown';
                            }
                        } else {
                            // explicitly note that email was not requested
                            response.emailSkipped = true;
                        }

                        if (phone) {
                            if (waResult && waResult.status === 'fulfilled') {
                                response.sentToPhone = true;
                            } else if (waResult && waResult.status === 'rejected') {
                                response.phoneError = waResult.reason && waResult.reason.message ? waResult.reason.message : String(waResult.reason);
                            } else if (waResult && waResult.value && waResult.value.skipped) {
                                response.phoneSkipped = waResult.value.reason || true;
                            }
                        } else {
                            response.phoneSkipped = true;
                        }

                        // If email was requested but failed, treat as primary failure
                        if (email && !response.sentToEmail) {
                            return res.status(500).json({ message: 'Failed to send OTP via email', details: response });
                        }

                        // If email not requested and whatsapp also failed, return 500
                        if (!email && phone && !response.sentToPhone) {
                            return res.status(500).json({ message: 'Failed to send OTP via WhatsApp/phone', details: response });
                        }

                        res.json({ message: 'OTP processed', details: response });
                    })
                    .catch(execErr => {
                        db.close();
                        res.status(500).json({ message: 'Unexpected error sending OTP', error: execErr.message || String(execErr) });
                    });
            }
        );
    };

    // Lookup user by email if provided, otherwise by phone
    if (email) {
        db.get('SELECT * FROM users WHERE email = ?', [email], (err, user) => {
            if (err) {
                db.close();
                return res.status(500).json({ message: 'Database error', error: err.message });
            }
            storeOtpAndRespond(user);
        });
    } else {
        // use whatsapp_number or phone_number to find user
        const phoneLookup = (whatsapp_number || phone_number).toString().trim();
        db.get('SELECT * FROM users WHERE phone_number = ?', [phoneLookup], (err, user) => {
            if (err) {
                db.close();
                return res.status(500).json({ message: 'Database error', error: err.message });
            }
            storeOtpAndRespond(user);
        });
    }
});

/**
 * Confirm OTP for password reset
 */
app.post('/reset-password/confirm-otp', (req, res) => {
    const { email, otp } = req.body;
    if (!email || !otp) return res.status(400).json({ message: 'Email and OTP are required' });

    const db = new sqlite3.Database(dbPath);
    // Check OTP and expiration time
    db.get('SELECT verification_otp, otp_expiration FROM users WHERE email = ?', [email], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }

        // Check if OTP exists and is not expired
        if (!row || !row.verification_otp || !row.otp_expiration) {
            db.close();
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        // Check expiration
        const now = new Date();
        const expiration = new Date(row.otp_expiration);
        if (now > expiration) {
            db.close();
            return res.status(400).json({ message: 'OTP has expired' });
        }

        // Check OTP value
        if (row.verification_otp !== otp) {
            db.close();
            return res.status(400).json({ message: 'Invalid OTP' });
        }

        // OTP is valid - don't clear it yet, will be cleared after password reset
        db.close();
        res.json({ message: 'OTP confirmed. You can now reset your password.' });
    });
});

/**
 * Reset password after OTP confirmation
 */
app.post('/reset-password', async (req, res) => {
    const { email, new_password, otp } = req.body;
    if (!email || !new_password || !otp) {
        return res.status(400).json({ message: 'Email, OTP, and new password are required' });
    }

    const db = new sqlite3.Database(dbPath);
    // Verify OTP again before allowing password reset
    db.get('SELECT verification_otp, otp_expiration FROM users WHERE email = ?', [email], async (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }

        // Check if OTP exists and is not expired
        if (!row || !row.verification_otp || !row.otp_expiration) {
            db.close();
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        // Check expiration
        const now = new Date();
        const expiration = new Date(row.otp_expiration);
        if (now > expiration) {
            db.close();
            return res.status(400).json({ message: 'OTP has expired' });
        }

        // Check OTP value
        if (row.verification_otp !== otp) {
            db.close();
            return res.status(400).json({ message: 'Invalid OTP' });
        }

        try {
            const hashedPassword = await bcrypt.hash(new_password, 10);
            // Clear OTP and expiration only after successful password reset
            db.run(
                'UPDATE users SET password = ?, verification_otp = NULL, otp_expiration = NULL WHERE email = ?',
                [hashedPassword, email],
                (err) => {
                    db.close();
                    if (err) {
                        return res.status(500).json({ message: 'Failed to reset password', error: err.message });
                    }
                    res.json({ message: 'Password reset successfully' });
                }
            );
        } catch (hashErr) {
            db.close();
            res.status(500).json({ message: 'Error hashing password', error: hashErr.message });
        }
    });
});

/**
 * Automatically create category table if it doesn't exist
 */
const dbCategory = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database for category:', err.message);
    } else {
        const createCategoryTableSql = `
            CREATE TABLE IF NOT EXISTS category (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category_name TEXT NOT NULL,
                category_description TEXT,
                brands TEXT,
                image TEXT,
                meta_title TEXT,
                meta_description TEXT,
                meta_image TEXT
            )
        `;
        dbCategory.run(createCategoryTableSql, (err) => {
            if (err) {
                console.error('Failed to create category table:', err.message);
            } else {
                console.log('Category table is ready.');
            }
            dbCategory.close();
        });
    }
});

// Multer storage config
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, path.join(__dirname, 'public', 'uploads', 'categories'));
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, file.fieldname + '-' + uniqueSuffix + ext);
    }
});
const upload = multer({ storage });

// Ensure upload directory exists
const uploadDir = path.join(__dirname, 'public', 'uploads', 'categories');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

/**
 * Upload category image
 */
app.post('/api/categories/upload-image', upload.single('image'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
    }
    // Return the relative path to be stored in DB
    const imagePath = `/uploads/categories/${req.file.filename}`;
    res.json({ image: imagePath });
});

/**
 * Upload meta image for category
 */
app.post('/api/categories/upload-meta-image', upload.single('meta_image'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
    }
    // Return the relative path to be stored in DB
    const metaImagePath = `/uploads/categories/${req.file.filename}`;
    res.json({ meta_image: metaImagePath });
});

/**
 * Get all categories
 */
app.get('/api/categories', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT * FROM category', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        res.json(rows);
    });
});

/**
 * Get a single category by ID
 */
app.get('/api/categories/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM category WHERE id = ?', [id], (err, row) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            return res.status(404).json({ message: 'Category not found' });
        }
        res.json(row);
    });
});

/**
 * Add a new category
 */
app.post('/api/categories', upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'meta_image', maxCount: 1 }
]), (req, res) => {
    const {
        category_name,
        category_description,
        brands,
        meta_title,
        meta_description
    } = req.body;

    let image = '';
    let meta_image = '';

    if (req.files && req.files['image'] && req.files['image'][0]) {
        image = `/uploads/categories/${req.files['image'][0].filename}`;
    } else if (req.body.image) {
        image = req.body.image;
    }

    if (req.files && req.files['meta_image'] && req.files['meta_image'][0]) {
        meta_image = `/uploads/categories/${req.files['meta_image'][0].filename}`;
    } else if (req.body.meta_image) {
        meta_image = req.body.meta_image;
    }

    if (!category_name) {
        return res.status(400).json({ message: 'Category name is required' });
    }

    const db = new sqlite3.Database(dbPath);
    db.run(
        `INSERT INTO category (category_name, category_description, brands, image, meta_title, meta_description, meta_image)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
            category_name,
            category_description || '',
            brands || '',
            image || '',
            meta_title || '',
            meta_description || '',
            meta_image || ''
        ],
        function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to add category', error: err.message });
            }
            res.json({ message: 'Category added successfully', id: this.lastID });
        }
    );
});

/**
 * Edit a category
 */
app.put('/api/categories/:id', upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'meta_image', maxCount: 1 }
]), (req, res) => {
    const { id } = req.params;
    const {
        category_name,
        category_description,
        brands,
        meta_title,
        meta_description
    } = req.body;

    if (!category_name) {
        return res.status(400).json({ message: 'Category name is required' });
    }

    const db = new sqlite3.Database(dbPath);

    // Get old image and meta_image path to delete if replaced
    db.get('SELECT image, meta_image FROM category WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Category not found' });
        }

        let image = row.image;
        let meta_image = row.meta_image;

        if (req.files && req.files['image'] && req.files['image'][0]) {
            image = `/uploads/categories/${req.files['image'][0].filename}`;
            // Delete old image if exists and is different
            if (row.image && row.image !== image) {
                const oldImagePath = path.join(__dirname, 'public', row.image);
                if (fs.existsSync(oldImagePath)) {
                    fs.unlink(oldImagePath, () => { });
                }
            }
        } else if (req.body.image) {
            image = req.body.image;
        }

        if (req.files && req.files['meta_image'] && req.files['meta_image'][0]) {
            meta_image = `/uploads/categories/${req.files['meta_image'][0].filename}`;
            // Delete old meta_image if exists and is different
            if (row.meta_image && row.meta_image !== meta_image) {
                const oldMetaImagePath = path.join(__dirname, 'public', row.meta_image);
                if (fs.existsSync(oldMetaImagePath)) {
                    fs.unlink(oldMetaImagePath, () => { });
                }
            }
        } else if (req.body.meta_image) {
            meta_image = req.body.meta_image;
        }

        db.run(
            `UPDATE category SET
                category_name = ?,
                category_description = ?,
                brands = ?,
                image = ?,
                meta_title = ?,
                meta_description = ?,
                meta_image = ?
             WHERE id = ?`,
            [
                category_name,
                category_description || '',
                brands || '',
                image || '',
                meta_title || '',
                meta_description || '',
                meta_image || '',
                id
            ],
            function (err) {
                db.close();
                if (err) {
                    return res.status(500).json({ message: 'Failed to update category', error: err.message });
                }
                if (this.changes === 0) {
                    return res.status(404).json({ message: 'Category not found' });
                }
                res.json({ message: 'Category updated successfully' });
            }
        );
    });
});

/**
 * Delete a category and its images
 */
app.delete('/api/categories/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    // Get image and meta_image path before deleting
    db.get('SELECT image, meta_image FROM category WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Category not found' });
        }

        const imagePath = row.image ? path.join(__dirname, 'public', row.image) : null;
        const metaImagePath = row.meta_image ? path.join(__dirname, 'public', row.meta_image) : null;

        db.run('DELETE FROM category WHERE id = ?', [id], function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to delete category', error: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ message: 'Category not found' });
            }
            // Delete image files if exist
            if (imagePath && fs.existsSync(imagePath)) {
                fs.unlink(imagePath, () => { });
            }
            if (metaImagePath && fs.existsSync(metaImagePath)) {
                fs.unlink(metaImagePath, () => { });
            }
            res.json({ message: 'Category deleted successfully' });
        });
    });
});

/**
 * Automatically create products table if it doesn't exist
 */
const dbProduct = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database for products:', err.message);
    } else {
        const createProductTableSql = `
            CREATE TABLE IF NOT EXISTS products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_name TEXT NOT NULL,
                description TEXT,
                thumbnail TEXT,
                gallery TEXT,
                product_category INTEGER,
                product_tags TEXT,
                product_brand TEXT,
                product_unit TEXT,
                price REAL,
                stock INTEGER,
                code TEXT,
                product_discount REAL,
                min_purchase_qty INTEGER,
                max_purchase_qty INTEGER,
                sell_target INTEGER,
                sell_target_deadline TEXT,
                product_status TEXT,
                meta_title TEXT,
                meta_description TEXT,
                meta_image TEXT,
                FOREIGN KEY (product_category) REFERENCES category(id)
            )
        `;
        dbProduct.run(createProductTableSql, (err) => {
            if (err) {
                console.error('Failed to create products table:', err.message);
            } else {
                console.log('Products table is ready.');
            }
            dbProduct.close();
        });
    }
});

/**
 * Multer storage for product images (thumbnails, gallery, meta_image)
 */
const productStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, path.join(__dirname, 'public', 'uploads', 'products'));
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, file.fieldname + '-' + uniqueSuffix + ext);
    }
});
const productUpload = multer({ storage: productStorage });

// Ensure product upload directory exists
const productUploadDir = path.join(__dirname, 'public', 'uploads', 'products');
if (!fs.existsSync(productUploadDir)) {
    fs.mkdirSync(productUploadDir, { recursive: true });
}

/**
 * Upload product image (thumbnail, meta_image, gallery)
 */
app.post('/api/products/upload-image', productUpload.single('image'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
    }
    const imagePath = `/uploads/products/${req.file.filename}`;
    res.json({ image: imagePath });
});

/**
 * Upload product gallery images (multiple)
 */
app.post('/api/products/upload-gallery', productUpload.array('gallery', 10), (req, res) => {
    if (!req.files || req.files.length === 0) {
        return res.status(400).json({ message: 'No files uploaded' });
    }
    const galleryPaths = req.files.map(file => `/uploads/products/${file.filename}`);
    res.json({ gallery: galleryPaths });
});

/**
 * Get all products
 */
app.get('/api/products', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT * FROM products', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        // Parse gallery JSON for each product
        rows.forEach(row => {
            if (row.gallery) {
                try {
                    row.gallery = JSON.parse(row.gallery);
                } catch {
                    row.gallery = [];
                }
            } else {
                row.gallery = [];
            }
        });
        res.json(rows);
    });
});

/**
 * Get a single product by ID
 */
app.get('/api/products/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM products WHERE id = ?', [id], (err, row) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            return res.status(404).json({ message: 'Product not found' });
        }
        if (row.gallery) {
            try {
                row.gallery = JSON.parse(row.gallery);
            } catch {
                row.gallery = [];
            }
        } else {
            row.gallery = [];
        }
        res.json(row);
    });
});

/**
 * Add a new product
 */
app.post('/api/products', productUpload.fields([
    { name: 'thumbnail', maxCount: 1 },
    { name: 'meta_image', maxCount: 1 },
    { name: 'gallery', maxCount: 10 }
]), (req, res) => {
    const {
        product_name,
        description,
        product_category,
        product_tags,
        product_brand,
        product_unit,
        price,
        stock,
        code,
        product_discount,
        min_purchase_qty,
        max_purchase_qty,
        sell_target,
        sell_target_deadline,
        product_status,
        meta_title,
        meta_description,
        purchased_price
    } = req.body;

    if (!product_name) {
        return res.status(400).json({ message: 'Product name is required' });
    }

    let thumbnail = '';
    let meta_image = '';
    let gallery = [];

    if (req.files && req.files['thumbnail'] && req.files['thumbnail'][0]) {
        thumbnail = `/uploads/products/${req.files['thumbnail'][0].filename}`;
    } else if (req.body.thumbnail) {
        thumbnail = req.body.thumbnail;
    }

    if (req.files && req.files['meta_image'] && req.files['meta_image'][0]) {
        meta_image = `/uploads/products/${req.files['meta_image'][0].filename}`;
    } else if (req.body.meta_image) {
        meta_image = req.body.meta_image;
    }

    if (req.files && req.files['gallery']) {
        gallery = req.files['gallery'].map(file => `/uploads/products/${file.filename}`);
    } else if (req.body.gallery) {
        // Accept gallery as JSON string or array
        try {
            gallery = Array.isArray(req.body.gallery) ? req.body.gallery : JSON.parse(req.body.gallery);
        } catch {
            gallery = [];
        }
    }

    const db = new sqlite3.Database(dbPath);
    db.run(
        `INSERT INTO products (
            product_name, description, thumbnail, gallery, product_category, product_tags, product_brand, product_unit,
            price, stock, code, product_discount, min_purchase_qty, max_purchase_qty, sell_target, sell_target_deadline,
            product_status, meta_title, meta_description, meta_image, purchased_price
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            product_name,
            description || '',
            thumbnail || '',
            JSON.stringify(gallery),
            product_category || null,
            product_tags || '',
            product_brand || '',
            product_unit || '',
            price || null,
            stock || null,
            code || '',
            product_discount || null,
            min_purchase_qty || null,
            max_purchase_qty || null,
            sell_target || null,
            sell_target_deadline || '',
            product_status || '',
            meta_title || '',
            meta_description || '',
            meta_image || '',
            purchased_price || ''
        ],
        function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to add product', error: err.message });
            }
            res.json({ message: 'Product added successfully', id: this.lastID });
        }
    );
});

/**
 * Edit a product
 */
app.put('/api/products/:id', productUpload.fields([
    { name: 'thumbnail', maxCount: 1 },
    { name: 'meta_image', maxCount: 1 },
    { name: 'gallery', maxCount: 10 }
]), (req, res) => {
    const { id } = req.params;
    const {
        product_name,
        description,
        product_category,
        product_tags,
        product_brand,
        product_unit,
        price,
        stock,
        code,
        product_discount,
        min_purchase_qty,
        max_purchase_qty,
        sell_target,
        sell_target_deadline,
        product_status,
        meta_title,
        meta_description,
        purchased_price
    } = req.body;

    if (!product_name) {
        return res.status(400).json({ message: 'Product name is required' });
    }

    const db = new sqlite3.Database(dbPath);

    db.get('SELECT thumbnail, meta_image, gallery FROM products WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Product not found' });
        }

        let thumbnail = row.thumbnail;
        let meta_image = row.meta_image;
        let gallery = [];

        // Handle thumbnail
        if (req.files && req.files['thumbnail'] && req.files['thumbnail'][0]) {
            thumbnail = `/uploads/products/${req.files['thumbnail'][0].filename}`;
            if (row.thumbnail && row.thumbnail !== thumbnail) {
                const oldThumbPath = path.join(__dirname, 'public', row.thumbnail);
                if (fs.existsSync(oldThumbPath)) fs.unlink(oldThumbPath, () => { });
            }
        } else if (req.body.thumbnail) {
            thumbnail = req.body.thumbnail;
        }

        // Handle meta_image
        if (req.files && req.files['meta_image'] && req.files['meta_image'][0]) {
            meta_image = `/uploads/products/${req.files['meta_image'][0].filename}`;
            if (row.meta_image && row.meta_image !== meta_image) {
                const oldMetaPath = path.join(__dirname, 'public', row.meta_image);
                if (fs.existsSync(oldMetaPath)) fs.unlink(oldMetaPath, () => { });
            }
        } else if (req.body.meta_image) {
            meta_image = req.body.meta_image;
        }

        // Handle gallery
        if (req.files && req.files['gallery']) {
            // Delete old gallery images if replaced
            if (row.gallery) {
                try {
                    const oldGallery = JSON.parse(row.gallery);
                    oldGallery.forEach(img => {
                        if (!gallery.includes(img)) {
                            const imgPath = path.join(__dirname, 'public', img);
                            if (fs.existsSync(imgPath)) fs.unlink(imgPath, () => { });
                        }
                    });
                } catch { }
            }
            gallery = req.files['gallery'].map(file => `/uploads/products/${file.filename}`);
        } else if (req.body.gallery) {
            try {
                gallery = Array.isArray(req.body.gallery) ? req.body.gallery : JSON.parse(req.body.gallery);
            } catch {
                gallery = [];
            }
        } else if (row.gallery) {
            try {
                gallery = JSON.parse(row.gallery);
            } catch {
                gallery = [];
            }
        }

        db.run(
            `UPDATE products SET
                product_name = ?,
                description = ?,
                thumbnail = ?,
                gallery = ?,
                product_category = ?,
                product_tags = ?,
                product_brand = ?,
                product_unit = ?,
                price = ?,
                stock = ?,
                code = ?,
                product_discount = ?,
                min_purchase_qty = ?,
                max_purchase_qty = ?,
                sell_target = ?,
                sell_target_deadline = ?,
                product_status = ?,
                meta_title = ?,
                meta_description = ?,
                meta_image = ?,
                purchased_price = ?
             WHERE id = ?`,
            [
                product_name,
                description || '',
                thumbnail || '',
                JSON.stringify(gallery),
                product_category || null,
                product_tags || '',
                product_brand || '',
                product_unit || '',
                price || null,
                stock || null,
                code || '',
                product_discount || null,
                min_purchase_qty || null,
                max_purchase_qty || null,
                sell_target || null,
                sell_target_deadline || '',
                product_status || '',
                meta_title || '',
                meta_description || '',
                meta_image || '',
                purchased_price || '',
                id
            ],
            function (err) {
                db.close();
                if (err) {
                    return res.status(500).json({ message: 'Failed to update product', error: err.message });
                }
                if (this.changes === 0) {
                    return res.status(404).json({ message: 'Product not found' });
                }
                res.json({ message: 'Product updated successfully' });
            }
        );
    });
});

/**
 * Delete a product and its images
 */
app.delete('/api/products/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT thumbnail, meta_image, gallery FROM products WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Product not found' });
        }

        const thumbPath = row.thumbnail ? path.join(__dirname, 'public', row.thumbnail) : null;
        const metaPath = row.meta_image ? path.join(__dirname, 'public', row.meta_image) : null;
        let gallery = [];
        if (row.gallery) {
            try {
                gallery = JSON.parse(row.gallery);
            } catch {
                gallery = [];
            }
        }

        db.run('DELETE FROM products WHERE id = ?', [id], function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to delete product', error: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ message: 'Product not found' });
            }
            // Delete images
            if (thumbPath && fs.existsSync(thumbPath)) fs.unlink(thumbPath, () => { });
            if (metaPath && fs.existsSync(metaPath)) fs.unlink(metaPath, () => { });
            gallery.forEach(img => {
                const imgPath = path.join(__dirname, 'public', img);
                if (fs.existsSync(imgPath)) fs.unlink(imgPath, () => { });
            });
            res.json({ message: 'Product deleted successfully' });
        });
    });
});

/**
 * Get all unique category names
 */
app.get('/api/categories_names', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT DISTINCT category_name FROM category', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        const names = rows.map(row => row.category_name);
        res.json(names);
    });
});

/**
 * Get all unique brand names
 */
app.get('/api/brands_names', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT DISTINCT brand_name FROM brands', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        const names = rows.map(row => row.brand_name);
        res.json(names);
    });
});

/**`
 * Automatically create brands table if it doesn't exist
 */
const dbBrands = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database for brands:', err.message);
    } else {
        const createBrandsTableSql = `
            CREATE TABLE IF NOT EXISTS brands (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                brand_name TEXT NOT NULL,
                brand_image TEXT,
                meta_title TEXT,
                meta_description TEXT,
                meta_image TEXT
            )
        `;
        dbBrands.run(createBrandsTableSql, (err) => {
            if (err) {
                console.error('Failed to create brands table:', err.message);
            } else {
                console.log('Brands table is ready.');
            }
            dbBrands.close();
        });
    }
});

/**
 * Multer storage for brand images (brand_image, meta_image)
 */
const brandStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, path.join(__dirname, 'public', 'uploads', 'brands'));
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, file.fieldname + '-' + uniqueSuffix + ext);
    }
});
const brandUpload = multer({ storage: brandStorage });

// Ensure brand upload directory exists
const brandUploadDir = path.join(__dirname, 'public', 'uploads', 'brands');
if (!fs.existsSync(brandUploadDir)) {
    fs.mkdirSync(brandUploadDir, { recursive: true });
}

/**
 * Upload brand image
 */
app.post('/api/brands/upload-image', brandUpload.single('brand_image'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
    }
    const imagePath = `/uploads/brands/${req.file.filename}`;
    res.json({ brand_image: imagePath });
});

/**
 * Upload brand meta image
 */
app.post('/api/brands/upload-meta-image', brandUpload.single('meta_image'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ message: 'No file uploaded' });
    }
    const metaImagePath = `/uploads/brands/${req.file.filename}`;
    res.json({ meta_image: metaImagePath });
});

/**
 * Get all brands
 */
app.get('/api/brands', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT * FROM brands', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        res.json(rows);
    });
});

/**
 * Get a single brand by ID
 */
app.get('/api/brands/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM brands WHERE id = ?', [id], (err, row) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            return res.status(404).json({ message: 'Brand not found' });
        }
        res.json(row);
    });
});

/**
 * Add a new brand
 */
app.post('/api/brands', brandUpload.fields([
    { name: 'brand_image', maxCount: 1 },
    { name: 'meta_image', maxCount: 1 }
]), (req, res) => {
    const {
        brand_name,
        meta_title,
        meta_description
    } = req.body;

    let brand_image = '';
    let meta_image = '';

    if (req.files && req.files['brand_image'] && req.files['brand_image'][0]) {
        brand_image = `/uploads/brands/${req.files['brand_image'][0].filename}`;
    } else if (req.body.brand_image) {
        brand_image = req.body.brand_image;
    }

    if (req.files && req.files['meta_image'] && req.files['meta_image'][0]) {
        meta_image = `/uploads/brands/${req.files['meta_image'][0].filename}`;
    } else if (req.body.meta_image) {
        meta_image = req.body.meta_image;
    }

    if (!brand_name) {
        return res.status(400).json({ message: 'Brand name is required' });
    }

    const db = new sqlite3.Database(dbPath);
    db.run(
        `INSERT INTO brands (brand_name, brand_image, meta_title, meta_description, meta_image)
         VALUES (?, ?, ?, ?, ?)`,
        [
            brand_name,
            brand_image || '',
            meta_title || '',
            meta_description || '',
            meta_image || ''
        ],
        function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to add brand', error: err.message });
            }
            res.json({ message: 'Brand added successfully', id: this.lastID });
        }
    );
});

/**
 * Edit a brand
 */
app.put('/api/brands/:id', brandUpload.fields([
    { name: 'brand_image', maxCount: 1 },
    { name: 'meta_image', maxCount: 1 }
]), (req, res) => {
    const { id } = req.params;
    const {
        brand_name,
        meta_title,
        meta_description
    } = req.body;

    if (!brand_name) {
        return res.status(400).json({ message: 'Brand name is required' });
    }

    const db = new sqlite3.Database(dbPath);

    db.get('SELECT brand_image, meta_image FROM brands WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Brand not found' });
        }

        let brand_image = row.brand_image;
        let meta_image = row.meta_image;

        if (req.files && req.files['brand_image'] && req.files['brand_image'][0]) {
            brand_image = `/uploads/brands/${req.files['brand_image'][0].filename}`;
            if (row.brand_image && row.brand_image !== brand_image) {
                const oldBrandImgPath = path.join(__dirname, 'public', row.brand_image);
                if (fs.existsSync(oldBrandImgPath)) fs.unlink(oldBrandImgPath, () => { });
            }
        } else if (req.body.brand_image) {
            brand_image = req.body.brand_image;
        }

        if (req.files && req.files['meta_image'] && req.files['meta_image'][0]) {
            meta_image = `/uploads/brands/${req.files['meta_image'][0].filename}`;
            if (row.meta_image && row.meta_image !== meta_image) {
                const oldMetaImgPath = path.join(__dirname, 'public', row.meta_image);
                if (fs.existsSync(oldMetaImgPath)) fs.unlink(oldMetaImgPath, () => { });
            }
        } else if (req.body.meta_image) {
            meta_image = req.body.meta_image;
        }

        db.run(
            `UPDATE brands SET
                brand_name = ?,
                brand_image = ?,
                meta_title = ?,
                meta_description = ?,
                meta_image = ?
             WHERE id = ?`,
            [
                brand_name,
                brand_image || '',
                meta_title || '',
                meta_description || '',
                meta_image || '',
                id
            ],
            function (err) {
                db.close();
                if (err) {
                    return res.status(500).json({ message: 'Failed to update brand', error: err.message });
                }
                if (this.changes === 0) {
                    return res.status(404).json({ message: 'Brand not found' });
                }
                res.json({ message: 'Brand updated successfully' });
            }
        );
    });
});

/**
 * Delete a brand and its images
 */
app.delete('/api/brands/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT brand_image, meta_image FROM brands WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Brand not found' });
        }

        const brandImgPath = row.brand_image ? path.join(__dirname, 'public', row.brand_image) : null;
        const metaImgPath = row.meta_image ? path.join(__dirname, 'public', row.meta_image) : null;

        db.run('DELETE FROM brands WHERE id = ?', [id], function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to delete brand', error: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ message: 'Brand not found' });
            }
            if (brandImgPath && fs.existsSync(brandImgPath)) fs.unlink(brandImgPath, () => { });
            if (metaImgPath && fs.existsSync(metaImgPath)) fs.unlink(metaImgPath, () => { });
            res.json({ message: 'Brand deleted successfully' });
        });
    });
});

/**
 * GET all products for bulk editing
 * Fetches all product data to display in the bulk editor table.
 * Renamed route to /api/product_bulk
 */
app.get('/api/product_bulk', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT * FROM products ORDER BY id ASC', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        // Attempt to parse gallery JSON for each product
        rows.forEach(row => {
            if (row.gallery) {
                try {
                    row.gallery = JSON.parse(row.gallery);
                } catch {
                    row.gallery = []; // Default to empty array on parse error
                }
            } else {
                row.gallery = [];
            }
        });
        res.json(rows);
    });
});


// Enhanced bulk update API that handles purchase prices, discounts, and regular product updates
app.put('/api/product_bulk', (req, res) => {
    const productsToUpdate = req.body;

    // 1. Validate Input
    if (!Array.isArray(productsToUpdate) || productsToUpdate.length === 0) {
        return res.status(400).json({ message: 'Request body must be a non-empty array.' });
    }

    const db = new sqlite3.Database(dbPath);

    db.serialize(() => {
        // 2. Start a Transaction
        db.run('BEGIN TRANSACTION;');

        const allowedFields = ['product_name', 'stock', 'price', 'product_unit', 'purchased_price', 'product_discount'];

        // Prepare promises for all update operations
        const updatePromises = productsToUpdate.map(product => {
            return new Promise((resolve, reject) => {
                if (!product.id) {
                    return reject(new Error('Each product object must have an "id".'));
                }

                const setClauses = [];
                const values = [];

                // 3. Dynamically build the SET clause for each product
                for (const field of allowedFields) {
                    if (product.hasOwnProperty(field)) {
                        setClauses.push(`${field} = ?`);
                        
                        // Handle different data types appropriately
                        switch (field) {
                            case 'purchased_price':
                            case 'price':
                                values.push(parseFloat(product[field]) || 0);
                                break;
                            case 'stock':
                                values.push(parseFloat(product[field]) || 0);
                                break;
                            case 'product_discount':
                                // Handle discount - can be null to clear discount, or number between 0-100
                                if (product[field] === null || product[field] === '') {
                                    values.push(null); // Clear discount
                                } else {
                                    const discount = parseFloat(product[field]);
                                    if (isNaN(discount) || discount < 0 || discount > 100) {
                                        return reject(new Error(`Invalid discount value for product ${product.id}. Discount must be between 0-100 or null.`));
                                    }
                                    values.push(discount);
                                }
                                break;
                            case 'product_unit':
                                // Handle product_unit as JSON string if it's an object/array
                                if (typeof product[field] === 'object' || Array.isArray(product[field])) {
                                    values.push(JSON.stringify(product[field]));
                                } else {
                                    values.push(product[field]);
                                }
                                break;
                            default:
                                values.push(product[field]);
                        }
                    }
                }

                // If no valid fields to update, just resolve
                if (values.length === 0) {
                    return resolve();
                }

                values.push(product.id); // Add id for the WHERE clause
                const sql = `UPDATE products SET ${setClauses.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`;

                db.run(sql, values, function (err) {
                    if (err) return reject(err);
                    resolve();
                });
            });
        });

        // 4. Execute all updates
        Promise.all(updatePromises)
            .then(() => {
                // 5. If all successful, commit the transaction
                db.run('COMMIT;', (err) => {
                    if (err) {
                        db.close();
                        return res.status(500).json({ message: 'Failed to commit transaction.', error: err.message });
                    }
                    
                    // Fetch and return the updated products
                    const productIds = productsToUpdate.map(p => p.id);
                    const placeholders = productIds.map(() => '?').join(',');
                    
                    db.all(`SELECT * FROM products WHERE id IN (${placeholders})`, productIds, (err, updatedProducts) => {
                        db.close();
                        
                        if (err) {
                            return res.status(500).json({ 
                                message: 'Products updated but failed to fetch updated data.', 
                                error: err.message 
                            });
                        }
                        
                        // Parse JSON fields for response
                        const productsWithParsedData = updatedProducts.map(product => {
                            // Parse gallery
                            if (product.gallery && typeof product.gallery === 'string') {
                                try {
                                    product.gallery = JSON.parse(product.gallery);
                                } catch (e) {
                                    product.gallery = [];
                                }
                            } else {
                                product.gallery = product.gallery || [];
                            }
                            
                            // Parse product_unit
                            if (product.product_unit && typeof product.product_unit === 'string') {
                                try {
                                    product.product_unit = JSON.parse(product.product_unit);
                                } catch (e) {
                                    // Keep as string if parsing fails
                                }
                            }
                            
                            // Parse product_tags
                            if (product.product_tags && typeof product.product_tags === 'string') {
                                try {
                                    product.product_tags = JSON.parse(product.product_tags);
                                } catch (e) {
                                    product.product_tags = [];
                                }
                            } else {
                                product.product_tags = product.product_tags || [];
                            }
                            
                            // Ensure numeric fields are numbers
                            product.price = parseFloat(product.price) || 0;
                            product.purchased_price = parseFloat(product.purchased_price) || 0;
                            product.stock = parseFloat(product.stock) || 0;
                            product.product_discount = product.product_discount !== null ? 
                                parseFloat(product.product_discount) : null;
                            
                            return product;
                        });
                        
                        res.json({ 
                            message: `Successfully updated ${productsToUpdate.length} products.`,
                            updatedProducts: productsWithParsedData,
                            totalUpdated: productsToUpdate.length
                        });
                    });
                });
            })
            .catch(err => {
                // 6. If any update fails, roll back the entire transaction
                db.run('ROLLBACK;', () => {
                    db.close();
                    res.status(500).json({ 
                        message: 'Failed to update products. Transaction was rolled back.', 
                        error: err.message 
                    });
                });
            });
    });
});

// Additional API for bulk discount operations only
app.put('/api/products/bulk-discount', (req, res) => {
    const { product_ids, discount_percent } = req.body;
    
    if (!Array.isArray(product_ids) || product_ids.length === 0) {
        return res.status(400).json({ message: 'product_ids must be a non-empty array' });
    }
    
    if (discount_percent === undefined) {
        return res.status(400).json({ message: 'discount_percent is required' });
    }
    
    let parsedDiscount = null;
    if (discount_percent !== null && discount_percent !== '') {
        parsedDiscount = parseFloat(discount_percent);
        if (isNaN(parsedDiscount) || parsedDiscount < 0 || parsedDiscount > 100) {
            return res.status(400).json({ message: 'discount_percent must be a number between 0-100 or null' });
        }
    }

    const db = new sqlite3.Database(dbPath);
    
    const placeholders = product_ids.map(() => '?').join(',');
    const query = `UPDATE products SET product_discount = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`;
    
    db.run(query, [parsedDiscount, ...product_ids], function(err) {
        if (err) {
            db.close();
            return res.status(500).json({ 
                message: 'Failed to update bulk discounts', 
                error: err.message 
            });
        }
        
        // Return the updated products with their new discount information
        db.all(`SELECT id, product_name, price, product_discount FROM products WHERE id IN (${placeholders})`, 
               product_ids, (err, products) => {
            db.close();
            
            if (err) {
                return res.status(500).json({ 
                    message: 'Discounts updated but failed to fetch product data', 
                    error: err.message 
                });
            }
            
            const productsWithParsedData = products.map(product => ({
                ...product,
                price: parseFloat(product.price) || 0,
                product_discount: product.product_discount !== null ? parseFloat(product.product_discount) : null
            }));
            
            res.json({
                message: `Successfully updated discounts for ${this.changes} products`,
                updatedCount: this.changes,
                discount_percent: parsedDiscount,
                updatedProducts: productsWithParsedData
            });
        });
    });
});

// API to clear discounts from multiple products
app.put('/api/products/bulk-clear-discounts', (req, res) => {
    const { product_ids } = req.body;
    
    if (!Array.isArray(product_ids) || product_ids.length === 0) {
        return res.status(400).json({ message: 'product_ids must be a non-empty array' });
    }

    const db = new sqlite3.Database(dbPath);
    
    const placeholders = product_ids.map(() => '?').join(',');
    const query = `UPDATE products SET product_discount = NULL, updated_at = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`;
    
    db.run(query, product_ids, function(err) {
        if (err) {
            db.close();
            return res.status(500).json({ 
                message: 'Failed to clear discounts', 
                error: err.message 
            });
        }
        
        res.json({
            message: `Successfully cleared discounts from ${this.changes} products`,
            clearedCount: this.changes
        });
    });
});

/**
 * Automatically creates the 'auto_stock_in' table on server startup if it doesn't exist.
 * This ensures the database schema is always ready for the application.
 */
const dbStockIn = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database for auto_stock_in setup:', err.message);
    } else {
        const createStockInTableSql = `
            CREATE TABLE IF NOT EXISTS auto_stock_in (
                -- A unique ID for each stock entry event
                id INTEGER PRIMARY KEY AUTOINCREMENT,
            
                -- The ID of the product being updated (links to the 'products' table)
                product_id INTEGER NOT NULL,
            
                -- The quantity of stock being added in this transaction
                quantity INTEGER NOT NULL CHECK(quantity > 0),
            
                -- The exact date and time the stock was added.
                -- Stored in UTC by default (CURRENT_TIMESTAMP), which is the recommended standard.
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            
                -- Who added the stock (e.g., username from the session)
                added_by TEXT NOT NULL,
            
                -- Ensures that the product_id actually exists in the products table
                FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
            );
        `;

        dbStockIn.run(createStockInTableSql, (err) => {
            if (err) {
                console.error('Failed to create auto_stock_in table:', err.message);
            } else {
                console.log('Table "auto_stock_in" is ready.');
            }
            // It's important to close the database connection after the operation.
            dbStockIn.close();
        });
    }
});

/**
 * PUT route to handle bulk stock-in transactions.
 * This is the UPDATED route with the session fix.
 */
app.put('/api/stock-in/bulk', (req, res) => {
    // 1. Check for an active user session
    if (!req.session.user || !req.session.user.id) {
        return res.status(401).json({
            message: 'Authentication error: You must be logged in to add stock.',
            error: 'User session not found.'
        });
    }

    const stockEntries = req.body;
    if (!Array.isArray(stockEntries) || stockEntries.length === 0) {
        return res.status(400).json({ message: 'Request body must be a non-empty array of stock entries.' });
    }

    const db = new sqlite3.Database(dbPath);

    // 2. Get the full name of the user from the session ID
    db.get('SELECT full_name FROM users WHERE id = ?', [req.session.user.id], (err, userRow) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error checking user authentication.', error: err.message });
        }
        if (!userRow) {
            db.close();
            return res.status(404).json({ message: 'Authenticated user not found.', error: 'User ID from session is not valid.' });
        }

        const added_by = userRow.full_name; // This is the user's name for the log

        // 3. Proceed with the database transaction
        db.serialize(() => {
            db.run('BEGIN TRANSACTION;');

            const promises = stockEntries.map(entry => {
                return new Promise((resolve, reject) => {
                    if (!entry.productId || !entry.quantity || entry.quantity <= 0) {
                        return reject(new Error('Each entry must have a valid productId and a positive quantity.'));
                    }

                    // Log the stock addition
                    const logSql = `INSERT INTO auto_stock_in (product_id, quantity, added_by) VALUES (?, ?, ?)`;
                    db.run(logSql, [entry.productId, entry.quantity, added_by], function (err) {
                        if (err) return reject(err);

                        // Update the product's main stock count
                        const updateSql = `UPDATE products SET stock = stock + ? WHERE id = ?`;
                        db.run(updateSql, [entry.quantity, entry.productId], function (err) {
                            if (err) return reject(err);
                            if (this.changes === 0) return reject(new Error(`Product with ID ${entry.productId} not found.`));
                            resolve();
                        });
                    });
                });
            });

            Promise.all(promises)
                .then(() => {
                    db.run('COMMIT;', (err) => {
                        db.close();
                        if (err) return res.status(500).json({ message: 'Failed to commit transaction.', error: err.message });
                        res.json({ message: 'Stock updated successfully!' });
                    });
                })
                .catch(error => {
                    db.run('ROLLBACK;', () => {
                        db.close();
                        res.status(500).json({
                            message: 'Transaction rolled back due to an error.',
                            error: error.message
                        });
                    });
                });
        });
    });
});


/**
 * GET the history of all stock-in transactions.
 */
app.get('/api/stock-in/history', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            s.id, 
            s.product_id, 
            p.product_name, 
            s.quantity, 
            s.added_by, 
            s.created_at
        FROM auto_stock_in s
        LEFT JOIN products p ON s.product_id = p.id
        ORDER BY s.id DESC
    `;
    db.all(sql, (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }

        // FIX: Send the raw UTC timestamp. The frontend is already set up to convert this to the user's timezone.
        const history = rows.map(row => ({
            ...row,
            created_at_pkt: row.created_at // Pass the UTC time directly
        }));
        res.json(history);
    });
});

// Keep the separate purchase_bulk endpoint for backward compatibility
app.put('/api/products/purchase_bulk', (req, res) => {
    const updates = req.body;

    if (!Array.isArray(updates) || updates.length === 0) {
        return res.status(400).json({ message: 'Request body must be a non-empty array.' });
    }

    // Enhanced validation with better error messages
    for (const u of updates) {
        if (!u || typeof u.id === 'undefined') {
            return res.status(400).json({ message: 'Each item must include "id".' });
        }
        
        // purchased_price is optional, but if provided must be valid
        if (u.hasOwnProperty('purchased_price')) {
            const price = parseFloat(u.purchased_price);
            if (isNaN(price) || price < 0) {
                return res.status(400).json({ message: `Invalid purchased_price for product id ${u.id}.` });
            }
        }
    }

    const db = new sqlite3.Database(dbPath);

    db.serialize(() => {
        db.run('BEGIN TRANSACTION;');

        const promises = updates.map(item => {
            return new Promise((resolve, reject) => {
                const purchasedPrice = item.purchased_price !== undefined ? parseFloat(item.purchased_price) : null;
                const sql = 'UPDATE products SET purchased_price = ? WHERE id = ?';
                db.run(sql, [purchasedPrice, item.id], function (err) {
                    if (err) return reject({ id: item.id, error: err.message });
                    if (this.changes === 0) return reject({ id: item.id, error: 'Product not found' });
                    resolve({ id: item.id });
                });
            });
        });

        Promise.all(promises)
            .then(results => {
                db.run('COMMIT;', (commitErr) => {
                    db.close();
                    if (commitErr) {
                        return res.status(500).json({ message: 'Failed to commit transaction', error: commitErr.message });
                    }
                    res.json({ 
                        message: 'Purchased prices updated successfully', 
                        updated: results.map(r => r.id),
                        count: results.length
                    });
                });
            })
            .catch(failure => {
                db.run('ROLLBACK;', () => {
                    db.close();
                    if (Array.isArray(failure)) {
                        return res.status(500).json({ 
                            message: 'Failed to update some products', 
                            errors: failure,
                            partialSuccess: true
                        });
                    } else if (failure && failure.id) {
                        return res.status(400).json({ 
                            message: 'Failed to update product', 
                            error: failure 
                        });
                    } else {
                        return res.status(500).json({ 
                            message: 'Failed to update products', 
                            error: failure && failure.error ? failure.error : String(failure) 
                        });
                    }
                });
            });
    });
});

/**
 * Automatically creates the 'coupons' table on server startup if it doesn't exist.
 * This ensures the database schema is always ready for the application.
 */
const dbCoupons = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database for coupons setup:', err.message);
    } else {
        const createCouponsTableSql = `
            CREATE TABLE IF NOT EXISTS coupons (
                -- A unique identifier for each coupon
                id INTEGER PRIMARY KEY AUTOINCREMENT,

                -- The unique code customers will use (e.g., 'SUMMER25')
                coupon_code TEXT NOT NULL UNIQUE,

                -- The value of the discount
                discount_amount REAL NOT NULL,

                -- Type of discount: 'percent' or 'fixed' amount
                discount_type TEXT NOT NULL CHECK(discount_type IN ('percent', 'fixed')),

                -- The date the coupon becomes valid
                start_date TEXT NOT NULL,

                -- The date the coupon expires
                end_date TEXT NOT NULL,

                -- An optional image URL for the coupon banner
                coupon_banner TEXT,

                -- The minimum purchase amount required to use the coupon
                min_spend REAL DEFAULT 0,

                -- For percentage discounts, the maximum discount amount that can be applied
                max_discount_amount REAL,

                -- The total number of times the coupon can be used across all customers
                total_usage_limit INTEGER NOT NULL,

                -- The number of times a single customer can use the coupon
                usage_limit_per_customer INTEGER NOT NULL,

                -- Timestamp of when the coupon was created
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `;

        dbCoupons.run(createCouponsTableSql, (err) => {
            if (err) {
                console.error('Failed to create coupons table:', err.message);
            } else {
                console.log('Table "coupons" is ready.');
            }
            // Close the database connection after the operation
            dbCoupons.close();
        });
    }
});

// --- Multer Storage Configuration for Coupon Banners ---
const couponStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, 'public', 'uploads', 'coupons');
        // Ensure the upload directory exists
        fs.mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, 'banner-' + uniqueSuffix + ext);
    }
});

const couponUpload = multer({ storage: couponStorage });

// --- API Routes for Managing Coupons ---

/**
 * GET all coupons
 */
app.get('/api/coupons', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT * FROM coupons ORDER BY id DESC', (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        res.json(rows);
    });
});

/**
 * GET a single coupon by its ID
 */
app.get('/api/coupons/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM coupons WHERE id = ?', [id], (err, row) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            return res.status(404).json({ message: 'Coupon not found' });
        }
        res.json(row);
    });
});

/**
 * POST (add) a new coupon
 */
app.post('/api/coupons', couponUpload.single('coupon_banner'), (req, res) => {
    const {
        coupon_code,
        discount_amount,
        discount_type,
        start_date,
        end_date,
        min_spend,
        max_discount_amount,
        total_usage_limit,
        usage_limit_per_customer
    } = req.body;

    if (!coupon_code || !discount_amount || !discount_type || !start_date || !end_date || !total_usage_limit || !usage_limit_per_customer) {
        return res.status(400).json({ message: 'Missing required fields.' });
    }

    const coupon_banner = req.file ? `/uploads/coupons/${req.file.filename}` : null;

    const sql = `INSERT INTO coupons (coupon_code, discount_amount, discount_type, start_date, end_date, coupon_banner, min_spend, max_discount_amount, total_usage_limit, usage_limit_per_customer)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const params = [
        coupon_code, discount_amount, discount_type, start_date, end_date,
        coupon_banner, min_spend || 0, max_discount_amount || null,
        total_usage_limit, usage_limit_per_customer
    ];

    const db = new sqlite3.Database(dbPath);
    db.run(sql, params, function (err) {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Failed to add coupon.', error: err.message });
        }
        res.status(201).json({ message: 'Coupon added successfully', id: this.lastID });
    });
});

/**
 * PUT (update) an existing coupon by its ID
 */
app.put('/api/coupons/:id', couponUpload.single('coupon_banner'), (req, res) => {
    const { id } = req.params;
    const {
        coupon_code, discount_amount, discount_type, start_date, end_date,
        min_spend, max_discount_amount, total_usage_limit, usage_limit_per_customer
    } = req.body;

    if (!coupon_code || !discount_amount || !discount_type || !start_date || !end_date || !total_usage_limit || !usage_limit_per_customer) {
        return res.status(400).json({ message: 'Missing required fields.' });
    }

    const db = new sqlite3.Database(dbPath);

    db.get('SELECT coupon_banner FROM coupons WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Coupon not found' });
        }

        const oldBanner = row.coupon_banner;
        const newBanner = req.file ? `/uploads/coupons/${req.file.filename}` : oldBanner;

        const sql = `UPDATE coupons SET
                        coupon_code = ?, discount_amount = ?, discount_type = ?,
                        start_date = ?, end_date = ?, coupon_banner = ?, min_spend = ?,
                        max_discount_amount = ?, total_usage_limit = ?, usage_limit_per_customer = ?
                     WHERE id = ?`;
        const params = [
            coupon_code, discount_amount, discount_type, start_date, end_date,
            newBanner, min_spend, max_discount_amount, total_usage_limit,
            usage_limit_per_customer, id
        ];

        db.run(sql, params, function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to update coupon.', error: err.message });
            }
            if (req.file && oldBanner) {
                fs.unlink(path.join(__dirname, 'public', oldBanner), e => e && console.error("Failed to delete old banner:", e));
            }
            res.json({ message: 'Coupon updated successfully' });
        });
    });
});

/**
 * DELETE a coupon by its ID
 */
app.delete('/api/coupons/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT coupon_banner FROM coupons WHERE id = ?', [id], (err, row) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            db.close();
            return res.status(404).json({ message: 'Coupon not found' });
        }

        const bannerToDelete = row.coupon_banner;

        db.run('DELETE FROM coupons WHERE id = ?', [id], function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to delete coupon.', error: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ message: 'Coupon not found' });
            }
            if (bannerToDelete) {
                fs.unlink(path.join(__dirname, 'public', bannerToDelete), e => e && console.error("Failed to delete banner file:", e));
            }
            res.json({ message: 'Coupon deleted successfully' });
        });
    });
});

/**
 * Automatically creates the 'blogs' table on server startup if it doesn't exist.
 */
const dbBlogs = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database for blogs setup:', err.message);
    } else {
        const createBlogsTableSql = `
            CREATE TABLE IF NOT EXISTS blogs (
                -- A unique identifier for each blog post
                id INTEGER PRIMARY KEY AUTOINCREMENT,

                -- The main title of the blog post
                title TEXT NOT NULL,

                -- A URL-friendly version of the title (e.g., 'my-awesome-post')
                slug TEXT NOT NULL UNIQUE,

                -- The full HTML content of the blog post
                content TEXT,

                -- URL to the main image for the post
                featured_image TEXT,

                -- The name of the post's author
                author TEXT,
                
                -- The current status of the post (draft or published)
                status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'published')),

                -- SEO: The title for search engine results
                meta_title TEXT,

                -- SEO: The description for search engine results
                meta_description TEXT,

                -- SEO: Comma-separated keywords
                meta_keywords TEXT,

                -- Timestamps for tracking creation and updates
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `;

        dbBlogs.run(createBlogsTableSql, (err) => {
            if (err) {
                console.error('Failed to create blogs table:', err.message);
            } else {
                console.log('Table "blogs" is ready.');
            }

            // It's important to close the database connection after the setup operation.
            dbBlogs.close((closeErr) => {
                if (closeErr) {
                    console.error('Error closing database for blogs setup:', closeErr.message);
                }
            });
        });
    }
});

// --- Directory Setup ---
const blogContentDir = path.join(__dirname, 'public', 'blog');
const blogUploadDir = path.join(__dirname, 'public', 'uploads', 'blogs');

// Ensure directories exist on startup
fs.mkdirSync(blogContentDir, { recursive: true });
fs.mkdirSync(blogUploadDir, { recursive: true });


// --- Multer Storage for Blog Images ---
const blogStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, blogUploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, 'featured-' + uniqueSuffix + ext);
    }
});

const blogUpload = multer({ storage: blogStorage });


// --- Helper Function to Generate Static HTML ---
function generateAndSaveStaticPage(blog) {
    const htmlTemplate = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="description" content="${blog.meta_description || ''}">
    <meta name="keywords" content="${blog.meta_keywords || ''}">
    <title>${blog.meta_title || blog.title}</title>
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.2/dist/css/bootstrap.min.css">
    <style> body { font-family: sans-serif; } .blog-header img { max-height: 400px; width: 100%; object-fit: cover; } </style>
</head>
<body>
    <div class="container py-5">
        <article>
            <header class="mb-4">
                <h1>${blog.title}</h1>
                <p class="text-muted">By ${blog.author || 'Anonymous'} on ${new Date(blog.created_at).toLocaleDateString()}</p>
                ${blog.featured_image ? `<div class="blog-header"><img src="${blog.featured_image.replace('/public', '')}" class="img-fluid rounded"></div>` : ''}
            </header>
            <section class="blog-content">
                ${blog.content}
            </section>
        </article>
    </div>
</body>
</html>`;
    const filePath = path.join(blogContentDir, `${blog.slug}.html`);
    fs.writeFileSync(filePath, htmlTemplate);
    console.log(`Static page generated for blog: ${blog.slug}.html`);
}


// --- API Routes for Blog Management ---

/**
 * GET all blog posts
 */
app.get('/api/blogs', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT id, title, slug, author, status, created_at FROM blogs ORDER BY id DESC', (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * POST a new blog post
 */
app.post('/api/blogs', blogUpload.single('featured_image'), (req, res) => {
    const { title, slug, content, author, status, meta_title, meta_description, meta_keywords } = req.body;
    if (!title || !slug) return res.status(400).json({ message: 'Title and Slug are required.' });

    const featured_image = req.file ? `/uploads/blogs/${req.file.filename}` : null;
    const sql = `INSERT INTO blogs (title, slug, content, author, status, meta_title, meta_description, meta_keywords, featured_image, updated_at) 
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`;
    const params = [title, slug, content, author, status, meta_title, meta_description, meta_keywords, featured_image];

    const db = new sqlite3.Database(dbPath);
    db.run(sql, params, function (err) {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Failed to create blog post.', error: err.message });
        }
        const newBlogId = this.lastID;
        db.get('SELECT * FROM blogs WHERE id = ?', [newBlogId], (err, row) => {
            db.close();
            if (row) generateAndSaveStaticPage(row);
            res.status(201).json({ message: 'Blog post created successfully', id: newBlogId });
        });
    });
});


/**
 * GET a single blog post by ID
 */
app.get('/api/blogs/:id', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM blogs WHERE id = ?', [req.params.id], (err, row) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (!row) return res.status(404).json({ message: 'Blog post not found' });
        res.json(row);
    });
});


/**
 * PUT (update) an existing blog post
 */
app.put('/api/blogs/:id', blogUpload.single('featured_image'), (req, res) => {
    const { id } = req.params;
    const { title, slug, content, author, status, meta_title, meta_description, meta_keywords } = req.body;
    if (!title || !slug) return res.status(400).json({ message: 'Title and Slug are required.' });

    const db = new sqlite3.Database(dbPath);
    db.get('SELECT slug, featured_image FROM blogs WHERE id = ?', [id], (err, oldBlog) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!oldBlog) {
            db.close();
            return res.status(404).json({ message: 'Blog post not found' });
        }

        const newImage = req.file ? `/uploads/blogs/${req.file.filename}` : oldBlog.featured_image;
        const sql = `UPDATE blogs SET 
                        title = ?, slug = ?, content = ?, author = ?, status = ?, 
                        meta_title = ?, meta_description = ?, meta_keywords = ?, 
                        featured_image = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE id = ?`;
        const params = [title, slug, content, author, status, meta_title, meta_description, meta_keywords, newImage, id];

        db.run(sql, params, function (err) {
            if (err) {
                db.close();
                return res.status(500).json({ message: 'Failed to update blog post', error: err.message });
            }

            // Cleanup old files and generate new ones
            if (oldBlog.slug !== slug) {
                fs.unlink(path.join(blogContentDir, `${oldBlog.slug}.html`), e => e && console.error("Failed to delete old static page:", e));
            }
            if (req.file && oldBlog.featured_image) {
                fs.unlink(path.join(__dirname, 'public', oldBlog.featured_image), e => e && console.error("Failed to delete old image:", e));
            }

            db.get('SELECT * FROM blogs WHERE id = ?', [id], (err, updatedBlog) => {
                db.close();
                if (updatedBlog) generateAndSaveStaticPage(updatedBlog);
                res.json({ message: 'Blog post updated successfully.' });
            });
        });
    });
});


/**
 * DELETE a blog post
 */
app.delete('/api/blogs/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT slug, featured_image FROM blogs WHERE id = ?', [id], (err, blog) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!blog) {
            db.close();
            return res.status(404).json({ message: 'Blog not found' });
        }

        db.run('DELETE FROM blogs WHERE id = ?', [id], function (err) {
            db.close();
            if (err) return res.status(500).json({ message: 'Failed to delete blog post', error: err.message });

            // Clean up files
            fs.unlink(path.join(blogContentDir, `${blog.slug}.html`), e => e && console.error("Could not delete static page:", e));
            if (blog.featured_image) {
                fs.unlink(path.join(__dirname, 'public', blog.featured_image), e => e && console.error("Could not delete featured image:", e));
            }

            res.json({ message: 'Blog post deleted successfully.' });
        });
    });
});

/**
 * GET All Customers
 * Fetches a list of all users where the role is specifically 'user'.
 * It returns all details for these users but excludes sensitive data like passwords.
 */
app.get('/api/customers', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    // Select all columns EXCEPT the password for security
    const sql = `SELECT id, full_name, email, phone_number, role, status, wallet FROM users WHERE role = 'user' ORDER BY id DESC`;

    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) {
            console.error('Database error fetching customers:', err.message);
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        res.json(rows);
    });
});


/**
 * PUT Toggle User Status (Active/Banned)
 * Toggles a user's status between 'active' and 'banned' based on their current state.
 */
app.put('/api/users/:id/toggle-status', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    // Step 1: Get the user's current status
    db.get('SELECT status FROM users WHERE id = ?', [id], (err, user) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!user) {
            db.close();
            return res.status(404).json({ message: 'User not found' });
        }

        // Step 2: Determine the new status
        const newStatus = user.status === 'active' ? 'banned' : 'active';

        // Step 3: Update the user's status in the database
        db.run('UPDATE users SET status = ? WHERE id = ?', [newStatus, id], function (err) {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Failed to update user status', error: err.message });
            }
            res.json({ message: `User status successfully updated to ${newStatus}.` });
        });
    });
});

/**
 * Automatically creates the 'orders' and 'order_items' tables on server startup if they don't exist.
 * This script establishes the core schema for the Point of Sale (POS) system.
 */
const dbOrders = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database for POS setup:', err.message);
    } else {
        dbOrders.serialize(() => {
            // --- 1. Create the main 'orders' table ---
            const createOrdersTableSql = `
                CREATE TABLE IF NOT EXISTS orders (
                    -- A unique identifier for each order
                    id INTEGER PRIMARY KEY AUTOINCREMENT,

                    -- Links to the customer who placed the order
                    customer_id INTEGER,

                    -- The total cost of all items before discounts
                    order_total REAL NOT NULL,

                    -- The value of any coupon or discount applied
                    discount_applied REAL DEFAULT 0,
                    
                    -- The final amount payable by the customer
                    final_amount REAL NOT NULL,

                    -- Tracks whether the order has been paid for
                    payment_status TEXT NOT NULL DEFAULT 'Unpaid' CHECK(payment_status IN ('Paid', 'Unpaid')),

                    -- Tracks the fulfillment state of the order
                    order_status TEXT NOT NULL DEFAULT 'Pending' CHECK(order_status IN ('Pending', 'Processed', 'Delivered', 'Cancelled')),

                    -- Links to the user (driver) assigned for delivery
                    assigned_driver_id INTEGER,

                    -- The date and time the order was placed
                    order_date TEXT DEFAULT CURRENT_TIMESTAMP,

                    FOREIGN KEY (customer_id) REFERENCES users(id),
                    FOREIGN KEY (assigned_driver_id) REFERENCES users(id)
                );
            `;

            dbOrders.run(createOrdersTableSql, (err) => {
                if (err) {
                    console.error('Failed to create "orders" table:', err.message);
                } else {
                    console.log('Table "orders" is ready.');
                }
            });

            // --- 2. Create the 'order_items' table to store products within each order ---
            const createOrderItemsTableSql = `
                CREATE TABLE IF NOT EXISTS order_items (
                    -- A unique identifier for each line item
                    id INTEGER PRIMARY KEY AUTOINCREMENT,

                    -- Links this item back to a specific order
                    order_id INTEGER NOT NULL,
                    
                    -- Links to the product that was sold
                    product_id INTEGER NOT NULL,

                    -- The number of units of this product that were sold
                    quantity INTEGER NOT NULL,

                    -- The sale price of a single unit *at the time of the transaction*
                    price_at_sale REAL NOT NULL,

                    -- The purchased price (cost) of a single unit *at the time of the transaction*
                    -- This is crucial for accurate profit reporting later.
                    purchased_price_at_sale REAL NOT NULL,

                    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
                    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
                );
            `;

            dbOrders.run(createOrderItemsTableSql, (err) => {
                if (err) {
                    console.error('Failed to create "order_items" table:', err.message);
                } else {
                    console.log('Table "order_items" is ready.');
                }
            });
        });

        // Close the database connection after all operations are queued
        dbOrders.close();
    }
});


// --- REWRITTEN & MORE ROBUST: Helper Function for Calculating Stock Deduction ---
/**
 * Calculates the amount of stock to deduct based on the unit and sub-unit.
 * @param {number} quantity - The number of items being sold.
 * @param {string} unit - The main unit type (e.g., 'Kg', 'Litre').
 * @param {string} subUnit - The specific sub-unit sold (e.g., '500 g').
 * @returns {number} The total fractional stock to deduct.
 */
function calculateStockDeduction(quantity, unit, subUnit) {
    const sub = subUnit.toLowerCase();
    let deductionFactor = 1.0; // Default: 1 base unit is deducted per item quantity.

    switch (unit) {
        case 'Kg':
        case 'Litre':
            if (sub.includes('500')) {
                deductionFactor = 0.5;
            } else if (sub.includes('250')) {
                deductionFactor = 0.25;
            }
            // For "1 Kg" or "1 Litre", the factor correctly remains 1.0
            break;
        case 'Pound':
            if (sub.includes('half')) {
                deductionFactor = 0.5;
            } else if (sub.includes('2')) {
                deductionFactor = 2.0;
            }
            break;
        case 'Dozen':
            if (sub.includes('half')) {
                deductionFactor = 0.5;
            }
            break;
        // For units like 'Pcs' and 'Bunch', the factor is 1.0, which is the default.
    }

    const totalDeduction = quantity * deductionFactor;
    // Server-side logging for debugging
    console.log(`[Stock Calculation] Item: ${subUnit}, Qty: ${quantity}, Deduction: ${totalDeduction}`);
    return totalDeduction;
}

// --- Barcode decoding & product lookup API ---
app.get('/api/pos/barcode/:barcode', (req, res) => {
  const code = req.params.barcode.trim();

  // Must be 13 digits numeric
  if (!/^\d{13}$/.test(code)) {
    return res.status(400).json({ message: 'Invalid barcode format' });
  }

  // Decode barcode structure:
  // Prefix (0–1), Product Code (2–6), Weight Digits (7–11), Check Digit (12)
  const prefix = code.slice(0, 2);
  const productCode = code.slice(2, 7);
  const weightDigits = code.slice(7, 12);
  const weightKg = parseInt(weightDigits, 10) / 1000; // 01004 => 1.004 kg

  // Query the product database by product code
  const db = new sqlite3.Database(dbPath);
  const sql = `
    SELECT id, product_name, price, stock, thumbnail, product_unit
    FROM products
    WHERE code = ?
  `;
  db.get(sql, [productCode], (err, product) => {
    db.close();
    if (err) {
      return res.status(500).json({ message: 'Database error', error: err.message });
    }
    if (!product) {
      return res.status(404).json({ message: 'Product not found for code ' + productCode });
    }

    res.json({
      prefix,
      product_code: productCode,
      product_id: product.id,
      product_name: product.product_name,
      price: parseFloat(product.price) || 0,
      quantity: weightKg,
      product_unit: product.product_unit || 'Kg',
      stock: parseFloat(product.stock) || 0,
      thumbnail: product.thumbnail || null
    });
  });
});



// --- Helper APIs for the POS Interface ---
app.get('/api/pos/products', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, product_name, price, stock, purchased_price, thumbnail, product_unit FROM products WHERE product_status = 'active'`;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});
app.get('/api/pos/customers', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, full_name FROM users WHERE role = 'user' AND status = 'active'`;
    db.all(sql, [], (err, rows) => { db.close(); res.json(rows); });
});
app.get('/api/pos/drivers', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, full_name FROM users WHERE role = 'driver' AND status = 'active'`;
    db.all(sql, [], (err, rows) => { db.close(); res.json(rows); });
});


// --- Core Order Management APIs ---
// Ensure customer_contacts table exists on startup (stores unique WhatsApp contacts)
const dbContactsInit = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database for customer_contacts setup:', err.message);
    } else {
        const createContactsTableSql = `
            CREATE TABLE IF NOT EXISTS customer_contacts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT,
                whatsapp_number TEXT UNIQUE,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        `;
        dbContactsInit.run(createContactsTableSql, (err) => {
            if (err) {
                console.error('Failed to create customer_contacts table:', err.message);
            } else {
                console.log('Table "customer_contacts" is ready.');
            }
            dbContactsInit.close();
        });
    }
});

/**
 * Create POS order endpoint that accepts a WhatsApp number, stores unique contacts, and sends the bill via WhatsApp.
 */
/**
 * Create POS order endpoint that accepts a WhatsApp number, stores unique contacts, and sends the bill via WhatsApp.
 */
app.post('/api/orders', (req, res) => {
  const {
    customer_id,
    customer_name_local,
    whatsapp_number,
    items,
    discount_applied,
    payment_status,
    shipping_address,
    source
  } = req.body;

  if ((!customer_id && !customer_name_local) || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'A customer and items are required.' });
  }

  const db = new sqlite3.Database(dbPath);
  let orderTotal = 0;
  let savedOrderId = null;
  let savedCustomerName = null;
  let savedFinalAmount = null;
  let savedItems = []; // Store items for WhatsApp message

  db.serialize(() => {
    db.run('BEGIN TRANSACTION;');

    // 1️⃣ Validate items & compute totals
    const validationPromises = items.map(item => {
      return new Promise((resolve, reject) => {
        db.get('SELECT stock, purchased_price, product_name FROM products WHERE id = ?', [item.product_id], (err, product) => {
          if (err) return reject(err);
          if (!product) return reject(new Error(`Product with ID ${item.product_id} not found.`));

          // Use decimal quantities directly (for weight-based items)
          const stockToDeduct = parseFloat(item.quantity);

          if (product.stock < stockToDeduct) {
            return reject(new Error(`Not enough stock for "${product.product_name}". Required: ${stockToDeduct}, Available: ${product.stock}`));
          }

          orderTotal += (parseFloat(item.price_at_sale) || 0) * (parseFloat(item.quantity) || 0);

          // enrich item for later insert and WhatsApp message
          item.purchased_price_at_sale = product.purchased_price;
          item.stockToDeduct = stockToDeduct;
          item.product_name = product.product_name;
          savedItems.push(item); // Store for WhatsApp
          
          resolve();
        });
      });
    });

    // 2️⃣ Resolve customer name
    const findCustomerName = new Promise((resolve, reject) => {
      if (customer_id) {
        db.get('SELECT full_name FROM users WHERE id = ?', [customer_id], (err, user) => {
          if (err) return reject(err);
          if (!user) return reject(new Error('Registered customer not found.'));
          resolve(user.full_name);
        });
      } else {
        resolve(customer_name_local);
      }
    });

    // 3️⃣ Insert Order + Items + Update Stock
    Promise.all([Promise.all(validationPromises), findCustomerName])
      .then(([_, nameToStore]) => {
        savedCustomerName = nameToStore;
        savedFinalAmount = orderTotal - (parseFloat(discount_applied) || 0);

        const orderSql = `
          INSERT INTO orders (customer_id, customer_name_local, order_total, discount_applied, final_amount, payment_status, shipping_address, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;
        db.run(orderSql, [
          customer_id || null,
          nameToStore,
          orderTotal,
          discount_applied || 0,
          savedFinalAmount,
          payment_status || 'Unpaid',
          shipping_address || null,
          source || 'POS'
        ], function (err) {
          if (err) throw err;
          savedOrderId = this.lastID;

          const itemPromises = items.map(item => {
            return new Promise((resolve, reject) => {
              const itemSql = `
                INSERT INTO order_items (order_id, product_id, quantity, price_at_sale, purchased_price_at_sale, sub_unit_at_sale)
                VALUES (?, ?, ?, ?, ?, ?)
              `;
              db.run(itemSql, [
                savedOrderId,
                item.product_id,
                parseFloat(item.quantity),
                parseFloat(item.price_at_sale),
                parseFloat(item.purchased_price_at_sale),
                item.sub_unit_at_sale || ''
              ], (err) => {
                if (err) return reject(err);

                // Deduct exact decimal stock
                const stockSql = `UPDATE products SET stock = stock - ? WHERE id = ?`;
                db.run(stockSql, [parseFloat(item.stockToDeduct), item.product_id], (err) => {
                  if (err) return reject(err);
                  resolve();
                });
              });
            });
          });

          // If WhatsApp number given, add to contacts
          const insertContactIfProvided = new Promise((resolve) => {
            if (!whatsapp_number) return resolve();
            db.run(
              'INSERT OR IGNORE INTO customer_contacts (name, whatsapp_number) VALUES (?, ?)',
              [nameToStore, whatsapp_number],
              (err) => {
                if (err) console.warn('Contact insert failed (non-fatal):', err.message);
                resolve();
              }
            );
          });

          Promise.all([insertContactIfProvided, Promise.all(itemPromises)])
            .then(() => { /* proceed to commit */ });
        });
      })
      .then(() => {
        db.run('COMMIT;', (err) => {
          if (err) {
            db.run('ROLLBACK;', () => { 
              db.close(); 
              return res.status(500).json({ message: 'Commit failed', error: err.message }); 
            });
            return;
          }

          // Close DB and respond, then asynchronously send WhatsApp (non-blocking)
          db.close();

          // Asynchronously send bill/confirmation via WhatsApp if number provided
          if (whatsapp_number) {
            const client = getClient();
            if (client) {
              // Use the existing helper to send a confirmation (fire-and-forget)
              try {
                sendWhatsAppConfirmationLocal({
                  client,
                  orderId: savedOrderId,
                  customerPhone: whatsapp_number,
                  customerName: savedCustomerName || 'Customer',
                  finalAmount: parseFloat(savedFinalAmount) || 0,
                  items: savedItems // Use the saved items with product names
                });
              } catch (e) {
                console.error('WhatsApp send error (non-fatal):', e.message);
              }
            } else {
              console.warn('WhatsApp client not initialized; skipping send.');
            }
          }

          return res.status(201).json({ 
            message: 'Order created successfully with decimal quantity and stock updated.',
            order_id: savedOrderId,
            final_amount: savedFinalAmount
          });
        });
      })
      .catch(err => {
        // Rollback on any error
        db.run('ROLLBACK;', () => {
          db.close();
          res.status(500).json({ message: 'Order creation failed', error: err.message });
        });
      });
  });
});

/**
 * Simple API to list saved unique contacts (optional)
 */
app.get('/api/contacts', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT id, name, whatsapp_number, created_at FROM customer_contacts ORDER BY id DESC', (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * Optional API to add/update a contact explicitly
 * - Uses INSERT OR REPLACE so number remains unique. Provide { name, whatsapp_number } in body.
 */
app.post('/api/contacts', (req, res) => {
    const { name, whatsapp_number } = req.body;
    if (!whatsapp_number) return res.status(400).json({ message: 'whatsapp_number is required' });

    const db = new sqlite3.Database(dbPath);
    // Try to insert new contact. If phone exists, update the name.
    const sql = `
        INSERT INTO customer_contacts (name, whatsapp_number)
        VALUES (?, ?)
        ON CONFLICT(whatsapp_number) DO UPDATE SET name = excluded.name, created_at = CURRENT_TIMESTAMP
    `;
    db.run(sql, [name || null, whatsapp_number], function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Failed to save contact', error: err.message });
        res.status(201).json({ message: 'Contact saved', id: this.lastID });
    });
});



// ... (GET All Orders, GET Single Order, and other APIs remain the same) ...
app.get('/api/orders', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT id, customer_name_local AS customer_name, final_amount, order_status, payment_status, source, order_date
        FROM orders
        ORDER BY id DESC
    `;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});
app.get('/api/orders/:id', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const orderSql = `
        SELECT o.*, d.full_name AS driver_name
        FROM orders o
        LEFT JOIN users d ON o.assigned_driver_id = d.id
        WHERE o.id = ?
    `;
    db.get(orderSql, [req.params.id], (err, order) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error', error: err.message }); }
        if (!order) { db.close(); return res.status(404).json({ message: 'Order not found' }); }

        const itemsSql = `
            SELECT oi.quantity, oi.price_at_sale, oi.sub_unit_at_sale, p.product_name
            FROM order_items oi
            JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = ?
        `;
        db.all(itemsSql, [req.params.id], (err, items) => {
            db.close();
            if (err) return res.status(500).json({ message: 'Database error loading items', error: err.message });

            order.items = items;
            order.customer_name = order.customer_name_local;
            res.json(order);
        });
    });
});
app.put('/api/orders/:id/status', (req, res) => {
    const { status } = req.body;
    const allowed = ['Pending', 'Processed', 'Delivered', 'Cancelled'];
    if (!status || !allowed.includes(status)) return res.status(400).json({ message: 'A valid status is required.' });

    const db = new sqlite3.Database(dbPath);
    db.run('UPDATE orders SET order_status = ? WHERE id = ?', [status, req.params.id], function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json({ message: 'Order status updated successfully.' });
    });
});
app.put('/api/orders/:id/assign-driver', (req, res) => {
    const { driver_id } = req.body;
    if (driver_id === undefined) return res.status(400).json({ message: 'Driver ID is required.' });

    const db = new sqlite3.Database(dbPath);
    db.run('UPDATE orders SET assigned_driver_id = ? WHERE id = ?', [driver_id || null, req.params.id], function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json({ message: 'Driver assigned successfully.' });
    });
});


// --- ORDER MANAGEMENT APIS ---

/**
 * GET All Orders (for Management View)
 * Fetches a summary of all orders, including customer and driver names.
 */
app.get('/api/manage/orders', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            o.id, 
            o.customer_name_local AS customer_name, 
            o.final_amount, 
            o.order_status, 
            o.payment_status, 
            o.source, 
            o.order_date,
            d.full_name AS driver_name
        FROM orders o
        LEFT JOIN users d ON o.assigned_driver_id = d.id
        ORDER BY o.id DESC
    `;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Single Order (Detailed View)
 * Fetches all details for a specific order, including the list of items.
 */
app.get('/api/manage/orders/:id', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const orderSql = `
        SELECT o.*, d.full_name AS driver_name
        FROM orders o
        LEFT JOIN users d ON o.assigned_driver_id = d.id
        WHERE o.id = ?
    `;
    db.get(orderSql, [req.params.id], (err, order) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error', error: err.message }); }
        if (!order) { db.close(); return res.status(404).json({ message: 'Order not found' }); }

        const itemsSql = `
            SELECT oi.quantity, oi.price_at_sale, oi.sub_unit_at_sale, p.product_name
            FROM order_items oi
            LEFT JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id = ?
        `;
        db.all(itemsSql, [req.params.id], (err, items) => {
            db.close();
            if (err) return res.status(500).json({ message: 'Database error loading items', error: err.message });

            order.items = items;
            order.customer_name = order.customer_name_local;
            res.json(order);
        });
    });
});

/**
 * GET All Drivers
 * Fetches all users with the 'driver' role for assignment dropdowns.
 */
app.get('/api/manage/drivers', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, full_name FROM users WHERE role = 'driver' AND status = 'active'`;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * Sends a structured WhatsApp notification to the assigned driver with delivery details.
 * This is non-blocking and fails gracefully.
 */
async function sendDriverWhatsAppNotification({ client, orderId, driverPhone, driverName, orderDetails, items }) {
    if (!client) {
        return console.warn(`[Order ${orderId}] ⚠️ WhatsApp client not initialized. Skipping driver notification.`);
    }

    const chatId = formatPhoneForWhatsApp(driverPhone);
    if (!chatId) {
        return console.error(`[Order ${orderId}] ❌ Invalid driver phone number format for WhatsApp: ${driverPhone}`);
    }
    
    // Prepare item list
    const itemList = items.map(item => 
        `  • ${item.quantity} ${item.sub_unit_at_sale} of ${item.product_name}`
    ).join('\n');
    
    // Construct the final message
    const message = 
`🔔 *NEW DELIVERY ASSIGNMENT* 🔔
Hello Driver ${driverName}, you have been assigned a new order.

*Order ID:* #${orderId}
*Customer:* ${orderDetails.customer_name_local}
*Delivery Address:* ${orderDetails.shipping_address}
*Total Due (Collect if Unpaid):* PKR${orderDetails.final_amount.toFixed(2)}

*Items to Deliver:*
${itemList}

*Action Required:* Please process and deliver this order promptly.
Thank you!`;

    try {
        await client.sendMessage(chatId, message);
        console.log(`[Order ${orderId}] ✅ WhatsApp notification sent to driver ${driverName} (${driverPhone}).`);
    } catch (error) {
        console.error(`[Order ${orderId}] ❌ Failed to send WhatsApp notification to driver: ${error.message}`);
    }
}

/**
 * PUT Assign Driver to Order
 * NEW LOGIC: Assigns the driver and sends a WhatsApp notification with order details to the driver.
 */
app.put('/api/manage/orders/:id/assign-driver', (req, res) => {
    const order_id = req.params.id;
    const { driver_id } = req.body;
    const client = getClient(); 

    if (driver_id === undefined) return res.status(400).json({ message: 'Driver ID is required.' });

    const db = new sqlite3.Database(dbPath);

    // Step 1: Update the order's assigned driver ID
    db.run('UPDATE orders SET assigned_driver_id = ? WHERE id = ?', [driver_id || null, order_id], function (err) {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Failed to assign driver', error: err.message });
        }

        // If assignment is successful and a driver ID was provided, proceed to fetch details for notification
        if (driver_id) {
            const fetchPromises = [];
            let driverInfo = {};
            let orderDetails = {};
            let orderItems = [];

            // --- A. Fetch Driver Info (Name, Phone) ---
            fetchPromises.push(new Promise((resolve, reject) => {
                db.get('SELECT full_name, phone_number FROM users WHERE id = ?', [driver_id], (err, user) => {
                    if (err || !user || !user.phone_number) {
                        console.warn(`Driver ID ${driver_id} not found or is missing phone number. Skipping notification.`);
                        resolve(false); // Signal that this step failed but don't halt process
                        return;
                    }
                    driverInfo = { driverName: user.full_name, driverPhone: user.phone_number };
                    resolve(true);
                });
            }));
            
            // --- B. Fetch Order and Item Details ---
            fetchPromises.push(new Promise((resolve, reject) => {
                // Fetch basic order details
                db.get('SELECT final_amount, shipping_address, customer_name_local FROM orders WHERE id = ?', [order_id], (err, order) => {
                    if (err || !order) {
                        console.error(`Order ID ${order_id} not found during notification fetch.`);
                        resolve(false); // Signal failure
                        return;
                    }
                    orderDetails = order;

                    // Fetch order items and join with products for the name
                    db.all(`
                        SELECT oi.quantity, oi.price_at_sale, oi.sub_unit_at_sale, p.product_name 
                        FROM order_items oi
                        JOIN products p ON oi.product_id = p.id
                        WHERE oi.order_id = ?
                    `, [order_id], (err, items) => {
                        if (err || items.length === 0) {
                            console.error(`Failed to fetch items for Order ID ${order_id}.`);
                            resolve(false);
                            return;
                        }
                        orderItems = items;
                        resolve(true);
                    });
                });
            }));

            // Execute all fetches
            Promise.all(fetchPromises)
                .then(([driverSuccess, orderSuccess]) => {
                    db.close(); // Close DB connection after all queries are done
                    
                    if (driverSuccess && orderSuccess) {
                        // Everything successful, send the notification
                        sendDriverWhatsAppNotification({
                            client: client,
                            orderId: order_id,
                            driverPhone: driverInfo.driverPhone,
                            driverName: driverInfo.driverName,
                            orderDetails: orderDetails,
                            items: orderItems
                        });
                        res.json({ message: 'Driver assigned successfully. Notification sent.' });
                    } else {
                        // At least one fetch failed (likely driver/order info)
                        // The order was already updated, so just return success with a warning
                        res.json({ message: 'Driver assigned successfully. Could not send notification due to missing data.' });
                    }
                })
                .catch(fetchErr => {
                    db.close();
                    console.error('Unexpected error during notification data fetch:', fetchErr);
                    // Still return success since the DB update succeeded
                    res.json({ message: 'Driver assigned successfully. Error occurred during notification attempt.' });
                });
        } else {
            // Driver was unassigned (driver_id is null)
            db.close();
            res.json({ message: 'Driver successfully unassigned from the order.' });
        }
    });
});

// PUT Update Order Status with stock restore on Cancelled
app.put('/api/manage/orders/:id/status', (req, res) => {
    const { status } = req.body;
    const allowed = ['Pending', 'Processed', 'Delivered', 'Cancelled'];
    if (!status || !allowed.includes(status)) return res.status(400).json({ message: 'A valid status is required.' });

    const orderId = req.params.id;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT order_status FROM orders WHERE id = ?', [orderId], (err, orderRow) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error', error: err.message }); }
        if (!orderRow) { db.close(); return res.status(404).json({ message: 'Order not found' }); }

        const prevStatus = orderRow.order_status;
        // If nothing changes, return early
        if (prevStatus === status) {
            db.close();
            return res.json({ message: 'Order already has the requested status.' });
        }

        // Only restore stock when transitioning into 'Cancelled' from a non-cancelled state
        const shouldRestoreStock = status === 'Cancelled' && prevStatus !== 'Cancelled';

        db.serialize(() => {
            db.run('BEGIN TRANSACTION;');

            const finishWithCommit = () => {
                db.run('UPDATE orders SET order_status = ? WHERE id = ?', [status, orderId], function (uErr) {
                    if (uErr) {
                        db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update status', error: uErr.message }); });
                        return;
                    }
                    db.run('COMMIT;', (cErr) => {
                        db.close();
                        if (cErr) return res.status(500).json({ message: 'Failed to commit transaction', error: cErr.message });
                        return res.json({ message: 'Order status updated successfully.' });
                    });
                });
            };

            if (!shouldRestoreStock) {
                // No stock restoration needed — just update status
                finishWithCommit();
                return;
            }

            // Fetch order items joined with products to compute restoration amounts
            const itemsSql = `
                SELECT oi.product_id, oi.quantity, oi.sub_unit_at_sale, p.product_unit
                FROM order_items oi
                LEFT JOIN products p ON oi.product_id = p.id
                WHERE oi.order_id = ?
            `;
            db.all(itemsSql, [orderId], (itErr, items) => {
                if (itErr) {
                    db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to fetch order items', error: itErr.message }); });
                    return;
                }

                // If no items, still proceed to update status
                if (!items || items.length === 0) {
                    finishWithCommit();
                    return;
                }

                const updatePromises = items.map(item => {
                    return new Promise((resolve, reject) => {
                        try {
                            // calculateStockToRestore(quantity, productUnitJson, subUnitSold)
                            const restoreAmount = calculateStockToRestore(item.quantity, item.product_unit || '[]', item.sub_unit_at_sale || '');
                            const updSql = `UPDATE products SET stock = stock + ? WHERE id = ?`;
                            db.run(updSql, [restoreAmount, item.product_id], function (pErr) {
                                if (pErr) return reject(pErr);
                                // If product id didn't match any row, still resolve (product may have been removed)
                                resolve();
                            });
                        } catch (calcErr) {
                            reject(calcErr);
                        }
                    });
                });

                Promise.all(updatePromises)
                    .then(() => finishWithCommit())
                    .catch(pErr => {
                        db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to restore stock. Transaction rolled back.', error: pErr.message }); });
                    });
            });
        });
    });
});


/**
 * PUT Toggle Payment Status
 * Flips the payment_status between 'Paid' and 'Unpaid'.
 */
app.put('/api/manage/orders/:id/toggle-payment', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT payment_status FROM orders WHERE id = ?', [id], (err, order) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error', error: err.message }); }
        if (!order) { db.close(); return res.status(404).json({ message: 'Order not found' }); }

        const newStatus = order.payment_status === 'Paid' ? 'Unpaid' : 'Paid';

        db.run('UPDATE orders SET payment_status = ? WHERE id = ?', [newStatus, id], function (err) {
            db.close();
            if (err) return res.status(500).json({ message: 'Failed to update payment status', error: err.message });
            res.json({ message: `Payment status updated to ${newStatus}.` });
        });
    });
});


/**
 * Automatically creates the 'wastage_log' table on server startup if it doesn't exist.
 */
const dbWastage = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database for wastage_log setup:', err.message);
    } else {
        const createWastageLogTableSql = `
            CREATE TABLE IF NOT EXISTS wastage_log (
                -- A unique ID for each wastage event
                id INTEGER PRIMARY KEY AUTOINCREMENT,

                -- The ID of the product being marked as wastage
                product_id INTEGER NOT NULL,

                -- The amount of stock wasted (e.g., 34.2 for KG)
                quantity_wasted REAL NOT NULL,

                -- The unit of measurement for the wasted quantity (e.g., 'Kg', 'Pcs')
                unit TEXT,

                -- A brief reason for the wastage (optional)
                reason TEXT,
                
                -- The name of the user who recorded the wastage
                recorded_by TEXT NOT NULL,

                -- The exact date and time the wastage was recorded
                recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

                FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
            )
        `;

        dbWastage.run(createWastageLogTableSql, (err) => {
            if (err) {
                console.error('Failed to create wastage_log table:', err.message);
            } else {
                console.log('Table "wastage_log" is ready.');
            }
            dbWastage.close();
        });
    }
});

// --- WASTAGE MANAGEMENT APIS ---

/**
 * GET All Products for Wastage Form
 */
app.get('/api/wastage/products', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, product_name, stock, product_unit FROM products ORDER BY product_name ASC`;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Wastage History
 */
app.get('/api/wastage/history', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            w.id,
            w.quantity_wasted,
            w.unit,
            w.reason,
            w.recorded_by,
            w.recorded_at,
            p.product_name
        FROM wastage_log w
        LEFT JOIN products p ON w.product_id = p.id
        ORDER BY w.id DESC
    `;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});


/**
 * POST Bulk Add Wastage
 * UPDATED: Now correctly fetches the user's full name from the database using the session ID.
 */
app.post('/api/wastage/bulk', (req, res) => {
    // SECURITY: Check for a valid user ID in the session.
    if (!req.session || !req.session.user || !req.session.user.id) {
        return res.status(401).json({ message: 'Authentication required. Please log in.' });
    }
    const userId = req.session.user.id;
    const wastageItems = req.body;

    if (!Array.isArray(wastageItems) || wastageItems.length === 0) {
        return res.status(400).json({ message: 'Request body must be a non-empty array of wastage items.' });
    }

    const db = new sqlite3.Database(dbPath);
    db.serialize(() => {
        db.run('BEGIN TRANSACTION;');

        // First, get the user's full name to use as 'recorded_by'
        new Promise((resolve, reject) => {
            db.get('SELECT full_name FROM users WHERE id = ?', [userId], (err, user) => {
                if (err) return reject(new Error('Database error fetching user details.'));
                if (!user) return reject(new Error('Authenticated user not found in database.'));
                resolve(user.full_name);
            });
        })
            .then(recorded_by => {
                const processingPromises = wastageItems.map(item => {
                    return new Promise((resolve, reject) => {
                        const { product_id, quantity_wasted, unit, reason } = item;

                        if (!product_id || !quantity_wasted || quantity_wasted <= 0) {
                            return reject(new Error('Each item must have a valid product_id and a positive quantity_wasted.'));
                        }

                        db.get('SELECT stock, product_name FROM products WHERE id = ?', [product_id], (err, product) => {
                            if (err) return reject(new Error('Database error during stock check.'));
                            if (!product) return reject(new Error(`Product with ID ${product_id} not found.`));
                            if (product.stock < quantity_wasted) {
                                return reject(new Error(`Not enough stock for "${product.product_name}". Wasting: ${quantity_wasted}, Available: ${product.stock}`));
                            }

                            const logSql = `INSERT INTO wastage_log (product_id, quantity_wasted, unit, reason, recorded_by) VALUES (?, ?, ?, ?, ?)`;
                            db.run(logSql, [product_id, quantity_wasted, unit, reason || null, recorded_by], function (err) {
                                if (err) return reject(new Error('Failed to log wastage entry.'));

                                const updateSql = `UPDATE products SET stock = stock - ? WHERE id = ?`;
                                db.run(updateSql, [quantity_wasted, product_id], function (err) {
                                    if (err) return reject(new Error('Failed to update product stock.'));
                                    resolve();
                                });
                            });
                        });
                    });
                });
                return Promise.all(processingPromises);
            })
            .then(() => {
                db.run('COMMIT;', (err) => {
                    if (err) throw err;
                    db.close();
                    res.status(201).json({ message: 'Wastage recorded and stock updated successfully.' });
                });
            })
            .catch(err => {
                db.run('ROLLBACK;', () => {
                    db.close();
                    res.status(500).json({ message: 'Failed to record wastage. Transaction rolled back.', error: err.message });
                });
            });
    });
});

// --- REPORTING APIS ---

/**
 * GET Summary Report
 * UPDATED: Provides a detailed breakdown of paid vs. unpaid sales and profit,
 * and includes total expenses and final net profit.
 */
app.get('/api/reports/summary', (req, res) => {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Start and end dates are required.' });
    }

    const db = new sqlite3.Database(dbPath);
    const summary = {};

    // SQL queries to fetch all required summary metrics within the date range
    const queries = {
        totalOrders: `SELECT COUNT(id) as value FROM orders WHERE date(order_date) BETWEEN date(?) AND date(?)`,
        paidSales: `SELECT SUM(final_amount) as value FROM orders WHERE payment_status = 'Paid' AND date(order_date) BETWEEN date(?) AND date(?)`,
        unpaidSales: `SELECT SUM(final_amount) as value FROM orders WHERE payment_status = 'Unpaid' AND order_status != 'Cancelled' AND date(order_date) BETWEEN date(?) AND date(?)`,
        
        // Profit from paid orders (Sales Price - Purchase Price) * Quantity
        paidProfit: `
            SELECT SUM((oi.price_at_sale - oi.purchased_price_at_sale) * oi.quantity) as value 
            FROM order_items oi 
            JOIN orders o ON oi.order_id = o.id 
            WHERE o.payment_status = 'Paid' AND date(o.order_date) BETWEEN date(?) AND date(?)
        `,
        
        // Profit from unpaid orders (Gross Profit Margin for all sales)
        unpaidProfit: `
            SELECT SUM((oi.price_at_sale - oi.purchased_price_at_sale) * oi.quantity) as value 
            FROM order_items oi 
            JOIN orders o ON oi.order_id = o.id 
            WHERE o.payment_status = 'Unpaid' AND o.order_status != 'Cancelled' AND date(o.order_date) BETWEEN date(?) AND date(?)
        `,

        // Total operational expenses. CAST is used to ensure the 'amount' (stored as TEXT) is summed numerically.
        totalExpenses: `
            SELECT SUM(CAST(amount as REAL)) as value 
            FROM Expenses 
            WHERE date(date) BETWEEN date(?) AND date(?)
        `
    };

    // Create a promise for each database query
    const promises = Object.entries(queries).map(([key, sql]) => {
        return new Promise((resolve, reject) => {
            db.get(sql, [startDate, endDate], (err, row) => {
                if (err) return reject(err);
                // Store the raw value, defaulting to 0 if null or undefined
                summary[key] = (row && row.value) ? row.value : 0;
                resolve();
            });
        });
    });

    // Execute all queries in parallel
    Promise.all(promises)
        .then(() => {
            db.close();

            // --- Perform Final Calculations and Formatting ---

            // Convert to numbers for accurate arithmetic
            const paidProfit = parseFloat(summary.paidProfit) || 0;
            const unpaidProfit = parseFloat(summary.unpaidProfit) || 0;
            const totalExpenses = parseFloat(summary.totalExpenses) || 0;

            // Calculate Gross Profit (from all sales, paid or unpaid)
            const totalProfit = paidProfit + unpaidProfit;
            
            // Calculate Net Profit (Gross Profit - Expenses)
            const netProfit = totalProfit - totalExpenses;

            // Format the final response object, rounding monetary values to 2 decimal places
            res.json({
                // Base metrics
                totalOrders: parseInt(summary.totalOrders) || 0,
                
                // Sales breakdown
                paidSales: parseFloat(parseFloat(summary.paidSales || 0).toFixed(2)),
                unpaidSales: parseFloat(parseFloat(summary.unpaidSales || 0).toFixed(2)),

                // Gross Profit breakdown
                paidProfit: parseFloat(paidProfit.toFixed(2)),
                unpaidProfit: parseFloat(unpaidProfit.toFixed(2)),
                totalProfit: parseFloat(totalProfit.toFixed(2)), // Total Gross Margin

                // Expenses and Net Profit
                totalExpenses: parseFloat(totalExpenses.toFixed(2)),
                netProfit: parseFloat(netProfit.toFixed(2)) // The final bottom line
            });
        })
        .catch(err => {
            db.close();
            console.error('Database error in summary report:', err.message);
            res.status(500).json({ message: 'Database error generating summary report', error: err.message });
        });
});



/**
 * GET Stock Purchase Report
 * UPDATED: Now groups by product and date, sums quantities, and calculates total purchase amount.
 */
app.get('/api/reports/stock-purchase', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            p.product_name,
            SUM(s.quantity) as total_quantity_added,
            SUM(s.quantity * p.purchased_price) as total_purchase_amount,
            GROUP_CONCAT(DISTINCT s.added_by) as users,
            date(s.created_at) as purchase_date
        FROM auto_stock_in s
        JOIN products p ON s.product_id = p.id
        WHERE date(s.created_at) BETWEEN date(?) AND date(?)
        GROUP BY p.product_name, purchase_date
        ORDER BY purchase_date DESC, p.product_name ASC
    `;
    db.all(sql, [startDate, endDate], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Orders Report
 */
app.get('/api/reports/orders', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT id, customer_name_local, final_amount, payment_status, order_status, source, order_date
        FROM orders
        WHERE date(order_date) BETWEEN date(?) AND date(?)
        ORDER BY id DESC
    `;
    db.all(sql, [startDate, endDate], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Product Sales Report
 */
app.get('/api/reports/product-sales', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            p.product_name,
            SUM(oi.quantity) as quantity_sold,
            SUM(oi.price_at_sale * oi.quantity) as total_sales,
            SUM((oi.price_at_sale - oi.purchased_price_at_sale) * oi.quantity) as profit
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        JOIN orders o ON oi.order_id = o.id
        WHERE date(o.order_date) BETWEEN date(?) AND date(?)
        GROUP BY p.product_name
        ORDER BY total_sales DESC
    `;
    db.all(sql, [startDate, endDate], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Category Wise Sales Report
 */
app.get('/api/reports/category-sales', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            p.product_category,
            SUM(oi.price_at_sale * oi.quantity) as total_sales
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        JOIN orders o ON oi.order_id = o.id
        WHERE date(o.order_date) BETWEEN date(?) AND date(?)
        GROUP BY p.product_category
        ORDER BY total_sales DESC
    `;
    db.all(sql, [startDate, endDate], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Delivery Status Wise Report
 */
app.get('/api/reports/delivery-status', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            order_status,
            COUNT(id) as order_count,
            SUM(final_amount) as total_amount
        FROM orders
        WHERE date(order_date) BETWEEN date(?) AND date(?)
        GROUP BY order_status
        ORDER BY order_count DESC
    `;
    db.all(sql, [startDate, endDate], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Product Stock Detail Report
 * Fetches the current stock level, price, and other details for all products.
 * Endpoint: /api/reports/stock-detail
 */
app.get('/api/reports/stock-detail', (req, res) => {
    // The stock detail report does not require date filtering, it shows current inventory.
    // If you needed to track stock over time, the SQL would be more complex.
    const db = new sqlite3.Database(dbPath);
    
    // Select all relevant product fields for a comprehensive stock report
    const sql = `
        SELECT 
            id,
            product_name,
            code,
            product_unit,
            stock,
            price,
            purchased_price
        FROM products
        ORDER BY product_name ASC
    `;
    
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) {
            console.error("Error fetching stock detail:", err.message);
            // Use 500 status code for internal server errors
            return res.status(500).json({ message: 'Database error fetching stock detail', error: err.message });
        }
        // Return the list of products with their stock details
        res.json(rows);
    });
});


app.get('/api/reports/wastage-log', (req, res) => {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate) {
        return res.status(400).json({ message: 'Missing startDate or endDate query parameters.' });
    }
    
    const db = new sqlite3.Database(dbPath);
    
    // FIX: The endDate needs to be appended with ' 23:59:59' to include the entire day, 
    // as 'recorded_at' includes a time component.
    const endOfDay = endDate + ' 23:59:59';

    const sql = `
        SELECT
            wl.id,
            wl.recorded_at,
            p.product_name,
            wl.quantity_wasted,
            wl.unit,
            wl.reason,
            wl.recorded_by
        FROM
            wastage_log wl
        JOIN
            products p ON wl.product_id = p.id
        WHERE
            -- Filter logs that occurred within the selected date range
            wl.recorded_at BETWEEN ? AND ?
        ORDER BY
            wl.recorded_at DESC;
    `;
    
    // Pass the modified end date
    db.all(sql, [startDate, endOfDay], (err, rows) => {
        db.close();
        if (err) {
            console.error("Error fetching wastage log:", err.message);
            // Use 500 status code for internal server errors
            return res.status(500).json({ message: 'Database error fetching wastage log', error: err.message });
        }
        // Return the list of wastage events
        res.json(rows);
    });
});



// --- USER MANAGEMENT APIS ---

/**
 * GET All Users (for Management)
 * Fetches all users who are not designated as 'customers'.
 */
app.get('/api/users', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    // Exclude password for security. The role IS NULL check includes admins/staff without a specific role.
    const sql = `SELECT id, full_name, email, phone_number, role, status FROM users WHERE role != 'user' OR role IS NULL`;
    db.all(sql, [], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

/**
 * GET Single User by ID
 * Fetches detailed information for one user, including their features.
 */
app.get('/api/users/:id', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, full_name, email, phone_number, role, status, features FROM users WHERE id = ?`;
    db.get(sql, [req.params.id], (err, row) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (!row) return res.status(404).json({ message: 'User not found' });

        // Parse the features JSON string into an array before sending
        try {
            row.features = JSON.parse(row.features || '[]');
        } catch (e) {
            row.features = [];
        }
        res.json(row);
    });
});

/**
 * POST Add a New User
 */
app.post('/api/users', async (req, res) => {
    const { full_name, email, phone_number, role, password, status, features } = req.body;

    if (!full_name || !email || !password || !role) {
        return res.status(400).json({ message: 'Full Name, Email, Password, and Role are required.' });
    }

    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        const db = new sqlite3.Database(dbPath);
        const sql = `INSERT INTO users (full_name, email, phone_number, role, password, status, features) VALUES (?, ?, ?, ?, ?, ?, ?)`;

        db.run(sql, [full_name, email, phone_number, role, hashedPassword, status || 'active', JSON.stringify(features || [])], function (err) {
            db.close();
            if (err) {
                if (err.message.includes('UNIQUE constraint failed')) {
                    return res.status(409).json({ message: 'A user with this email already exists.' });
                }
                return res.status(500).json({ message: 'Database error', error: err.message });
            }
            res.status(201).json({ message: 'User created successfully', id: this.lastID });
        });
    } catch (error) {
        res.status(500).json({ message: 'Error hashing password', error });
    }
});

/**
 * PUT Update an Existing User
 */
app.put('/api/users/:id', async (req, res) => {
    const { id } = req.params;
    const { full_name, email, phone_number, role, password, status, features } = req.body;

    let sql = 'UPDATE users SET full_name = ?, email = ?, phone_number = ?, role = ?, status = ?, features = ?';
    const params = [full_name, email, phone_number, role, status, JSON.stringify(features || [])];

    if (password) {
        try {
            const hashedPassword = await bcrypt.hash(password, 10);
            sql += ', password = ?';
            params.push(hashedPassword);
        } catch (error) {
            return res.status(500).json({ message: 'Error hashing password', error });
        }
    }

    sql += ' WHERE id = ?';
    params.push(id);

    const db = new sqlite3.Database(dbPath);
    db.run(sql, params, function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (this.changes === 0) return res.status(404).json({ message: 'User not found or no changes made' });
        res.json({ message: 'User updated successfully' });
    });
});

/**
 * DELETE a User
 */
app.delete('/api/users/:id', (req, res) => {
    // Optional: Add a check to prevent users from deleting their own account
    // if (req.session.user && req.session.user.id === parseInt(req.params.id, 10)) {
    //     return res.status(403).json({ message: "You cannot delete your own account." });
    // }

    const db = new sqlite3.Database(dbPath);
    db.run('DELETE FROM users WHERE id = ?', [req.params.id], function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (this.changes === 0) return res.status(404).json({ message: 'User not found' });
        res.json({ message: 'User deleted successfully' });
    });
});

// --- DRIVER DASHBOARD APIS ---

// NOTE: This code assumes that 'sqlite3', 'dbPath', and 'app' (Express instance)
// are defined in the broader context of your server file.

/**
 * GET Assigned Orders
 * Securely fetches all orders assigned to the currently logged-in driver.
 */
app.get('/api/driver/orders', (req, res) => {
    // SECURITY: Ensure a driver is logged in by checking the session.
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required. Please log in as a driver.' });
    }
    const driverId = req.session.user.id;

    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            o.id,
            o.customer_name_local,
            o.final_amount,
            o.payment_status,
            o.order_status,
            o.shipping_address,
            -- Fetch the customer's phone number using the customer_id if it exists
            u.phone_number AS customer_phone
        FROM orders o
        LEFT JOIN users u ON o.customer_id = u.id
        WHERE o.assigned_driver_id = ? 
        AND o.order_status IN ('Pending', 'Processed') -- Only show orders that need action
        ORDER BY o.id ASC
    `;

    db.all(sql, [driverId], (err, rows) => {
        db.close();
        if (err) {
            console.error('Driver Orders API Error:', err.message);
            return res.status(500).json({ message: 'Database error fetching assigned orders.' });
        }
        res.json(rows);
    });
});

app.put('/api/driver/orders/:id/status', (req, res) => {
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required.' });
    }
    const driverId = req.session.user.id;
    const orderId = req.params.id;
    const { status } = req.body;

    const allowedStatuses = ['Processed', 'Delivered', 'Cancelled'];
    if (!status || !allowedStatuses.includes(status)) {
        return res.status(400).json({ message: 'A valid status is required.' });
    }

    const db = new sqlite3.Database(dbPath);

    // Verify order belongs to driver and get current status
    db.get('SELECT order_status FROM orders WHERE id = ? AND assigned_driver_id = ?', [orderId, driverId], (err, orderRow) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error.', error: err.message }); }
        if (!orderRow) { db.close(); return res.status(404).json({ message: 'Order not found or not assigned to you.' }); }

        const currentStatus = orderRow.order_status;
        if (currentStatus === status) { db.close(); return res.json({ message: `Order already ${status}.` }); }

        // If transitioning to Cancelled from a non-cancelled state, restore stock
        const needsRestore = (status === 'Cancelled' && currentStatus !== 'Cancelled');

        if (!needsRestore) {
            // Simple update without stock operations
            db.run('UPDATE orders SET order_status = ? WHERE id = ? AND assigned_driver_id = ?', [status, orderId, driverId], function (uErr) {
                db.close();
                if (uErr) return res.status(500).json({ message: 'Failed to update order status.', error: uErr.message });
                if (this.changes === 0) return res.status(404).json({ message: 'Order not found or not assigned to you.' });
                return res.json({ message: `Order status successfully updated to ${status}.` });
            });
            return;
        }

        // Begin transaction to restore stock and update order status atomically
        db.serialize(() => {
            db.run('BEGIN TRANSACTION;');

            // Fetch order items and product unit info
            db.all(`
                SELECT oi.product_id, oi.quantity, oi.sub_unit_at_sale, p.product_unit
                FROM order_items oi
                LEFT JOIN products p ON oi.product_id = p.id
                WHERE oi.order_id = ?
            `, [orderId], (itErr, items) => {
                if (itErr) {
                    db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to fetch order items.', error: itErr.message }); });
                    return;
                }

                // If no items, still update status
                if (!items || items.length === 0) {
                    db.run('UPDATE orders SET order_status = ? WHERE id = ?', [status, orderId], function (uErr) {
                        if (uErr) {
                            db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update order status.', error: uErr.message }); });
                            return;
                        }
                        db.run('COMMIT;', (cErr) => {
                            db.close();
                            if (cErr) return res.status(500).json({ message: 'Failed to commit transaction.', error: cErr.message });
                            return res.json({ message: `Order status successfully updated to ${status}.` });
                        });
                    });
                    return;
                }

                // Prepare update promises for each item
                const updatePromises = items.map(item => {
                    return new Promise((resolve, reject) => {
                        try {
                            // calculateStockToRestore is defined elsewhere in the file
                            const restoreAmount = calculateStockToRestore(item.quantity, item.product_unit || '[]', item.sub_unit_at_sale || '');

                            // If product_id is null/undefined, just resolve
                            if (!item.product_id) return resolve();

                            const updSql = `UPDATE products SET stock = stock + ? WHERE id = ?`;
                            db.run(updSql, [restoreAmount, item.product_id], function (pErr) {
                                if (pErr) return reject(pErr);
                                // resolve regardless of whether a row was changed (product might have been deleted)
                                resolve();
                            });
                        } catch (calcErr) {
                            return reject(calcErr);
                        }
                    });
                });

                Promise.all(updatePromises)
                    .then(() => {
                        // After restoring stock for all items, update order status
                        db.run('UPDATE orders SET order_status = ? WHERE id = ?', [status, orderId], function (uErr) {
                            if (uErr) {
                                db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update order status.', error: uErr.message }); });
                                return;
                            }
                            db.run('COMMIT;', (cErr) => {
                                db.close();
                                if (cErr) return res.status(500).json({ message: 'Failed to commit transaction.', error: cErr.message });
                                return res.json({ message: `Order status successfully updated to ${status}. Stock restored.` });
                            });
                        });
                    })
                    .catch(pErr => {
                        db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to restore stock. Transaction rolled back.', error: pErr.message }); });
                    });
            });
        });
    });
});
/**
 * PUT Toggle Payment Status (by Driver)
 * Allows a driver to update the payment status, e.g., for cash-on-delivery.
 */
app.put('/api/driver/orders/:id/toggle-payment', (req, res) => {
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required.' });
    }
    const driverId = req.session.user.id;
    const { id } = req.params;

    const db = new sqlite3.Database(dbPath);

    // First, verify the order belongs to the driver
    db.get('SELECT payment_status FROM orders WHERE id = ? AND assigned_driver_id = ?', [id, driverId], (err, order) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error verifying order.' });
        }
        if (!order) {
            db.close();
            return res.status(404).json({ message: 'Order not found or not assigned to you.' });
        }

        const newStatus = order.payment_status === 'Paid' ? 'Unpaid' : 'Paid';
        db.run('UPDATE orders SET payment_status = ? WHERE id = ?', [newStatus, id], function (err) {
            db.close();
            if (err) return res.status(500).json({ message: 'Failed to update payment status.' });
            res.json({ message: `Payment status updated to ${newStatus}.` });
        });
    });
});

/**
 * GET Order Details (including items)
 * Fetches full details for a specific order assigned to the driver, including the list of products.
 */
app.get('/api/driver/orders/:id/details', (req, res) => {
    // SECURITY: Ensure a driver is logged in and authorized.
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required. Please log in as a driver.' });
    }
    const driverId = req.session.user.id;
    const orderId = req.params.id;

    if (!orderId) {
        return res.status(400).json({ message: 'Order ID is required.' });
    }

    const db = new sqlite3.Database(dbPath);

    // 1. Fetch the main order details and customer info.
    const orderSql = `
        SELECT 
            o.id, o.order_date, o.final_amount, o.payment_status, o.order_status, o.shipping_address,
            o.customer_name_local, u.phone_number AS customer_phone
        FROM orders o
        LEFT JOIN users u ON o.customer_id = u.id
        WHERE o.id = ? AND o.assigned_driver_id = ?;
    `;

    db.get(orderSql, [orderId, driverId], (err, order) => {
        if (err) {
            db.close();
            console.error('Driver Order Details API Error (Order):', err.message);
            return res.status(500).json({ message: 'Database error fetching order details.' });
        }
        if (!order) {
            db.close();
            // SECURITY: Deny access if order is not found OR not assigned to this driver.
            return res.status(404).json({ message: 'Order not found or not assigned to you.' });
        }

        // 2. Fetch the line items for this order.
        // NOTE: We assume a 'products' table exists to get the actual product name/title.
        const itemsSql = `
            SELECT  oi.product_id,  oi.quantity,  oi.price_at_sale,  oi.sub_unit_at_sale, p.product_name  FROM order_items oi INNER JOIN products p  ON oi.product_id = p.id WHERE oi.order_id = ?;
        `;

        db.all(itemsSql, [orderId], (err, items) => {
            db.close();
            if (err) {
                console.error('Driver Order Details API Error (Items):', err.message);
                // Return the order details even if item fetching fails, but warn about missing items.
                return res.status(500).json({ ...order, items: [], warning: 'Could not fetch order items due to database error.' });
            }

            // Combine order details and items into a single response object.
            res.json({ ...order, items });
        });
    });
});

/**
 * GET Driver Order History
 * Fetches orders that have been completed (Delivered) or Cancelled by the driver.
 */
app.get('/api/driver/orders/history', (req, res) => {
    // SECURITY: Ensure a driver is logged in and authorized.
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required. Please log in as a driver.' });
    }
    const driverId = req.session.user.id;

    const db = new sqlite3.Database(dbPath);
    const sql = `
        SELECT 
            o.id,
            o.order_date,
            o.customer_name_local,
            o.final_amount,
            o.order_status
        FROM orders o
        WHERE o.assigned_driver_id = ? 
        AND o.order_status IN ('Delivered', 'Cancelled') -- Show only completed/resolved orders
        ORDER BY o.order_date DESC
    `;

    db.all(sql, [driverId], (err, rows) => {
        db.close();
        if (err) {
            console.error('Driver Order History API Error:', err.message);
            return res.status(500).json({ message: 'Database error fetching order history.' });
        }
        res.json(rows);
    });
});

app.post('/api/driver/orders/:id/process-payment', (req, res) => {
    // Ensure driver is logged in
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required. Please log in as a driver.' });
    }

    const driverId = req.session.user.id;
    const orderId = req.params.id;
    const amountReceived = parseFloat(req.body.amount_received);

    if (isNaN(amountReceived) || amountReceived < 0) {
        return res.status(400).json({ message: 'A valid non-negative amount_received is required.' });
    }

    const db = new sqlite3.Database(dbPath);

    db.get('SELECT id, final_amount, payment_status, customer_id, assigned_driver_id FROM orders WHERE id = ?', [orderId], (err, order) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error fetching order', error: err.message });
        }
        if (!order) {
            db.close();
            return res.status(404).json({ message: 'Order not found' });
        }

        // Ensure the driver is assigned to this order
        if (Number(order.assigned_driver_id) !== Number(driverId)) {
            db.close();
            return res.status(403).json({ message: 'You are not assigned to this order.' });
        }

        if (order.payment_status === 'Paid') {
            db.close();
            return res.status(400).json({ message: 'Order is already paid.' });
        }

        const finalAmount = parseFloat(order.final_amount) || 0;
        const customerId = order.customer_id;

        // Wallet adjustments require a linked customer account
        if (!customerId) {
            db.close();
            return res.status(400).json({ message: 'Order has no linked customer account. Cannot adjust wallet.' });
        }

        // Fetch customer's wallet and name
        db.get('SELECT wallet, full_name FROM users WHERE id = ?', [customerId], (err, user) => {
            if (err) {
                db.close();
                return res.status(500).json({ message: 'Database error fetching customer', error: err.message });
            }
            if (!user) {
                db.close();
                return res.status(404).json({ message: 'Customer not found' });
            }

            const currentWallet = typeof user.wallet === 'number' ? user.wallet : parseFloat(user.wallet || 0);

            // Case A: customer paid equal or more than final amount -> credit change to wallet and mark Paid
            if (amountReceived >= finalAmount) {
                const change = parseFloat((amountReceived - finalAmount).toFixed(2));
                const newWallet = parseFloat((currentWallet + change).toFixed(2));

                db.serialize(() => {
                    db.run('BEGIN TRANSACTION;');

                    db.run('UPDATE users SET wallet = ? WHERE id = ?', [newWallet, customerId], function (uErr) {
                        if (uErr) {
                            db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update wallet', error: uErr.message }); });
                            return;
                        }

                        // Update order: mark Paid and store received_amount
                        db.run("UPDATE orders SET payment_status = 'Paid', received_amount = ? WHERE id = ?", [amountReceived, orderId], function (oErr) {
                            if (oErr) {
                                db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update order', error: oErr.message }); });
                                return;
                            }

                            db.run('COMMIT;', (cErr) => {
                                db.close();
                                if (cErr) return res.status(500).json({ message: 'Failed to commit transaction', error: cErr.message });
                                return res.json({
                                    message: 'Payment processed. Order marked as Paid.',
                                    customer_id: customerId,
                                    customer_name: user.full_name,
                                    amount_received: amountReceived,
                                    final_amount: finalAmount,
                                    wallet_before: currentWallet,
                                    wallet_after: newWallet,
                                    credited_change: change
                                });
                            });
                        });
                    });
                });

            } else {
                // Case B: customer paid less -> attempt to cover deficit from wallet
                const deficit = parseFloat((finalAmount - amountReceived).toFixed(2));

                if (currentWallet < deficit) {
                    db.close();
                    return res.status(400).json({
                        message: 'Insufficient wallet balance to cover the remaining amount.',
                        deficit_required: deficit,
                        wallet_balance: currentWallet
                    });
                }

                const newWallet = parseFloat((currentWallet - deficit).toFixed(2));

                db.serialize(() => {
                    db.run('BEGIN TRANSACTION;');

                    db.run('UPDATE users SET wallet = ? WHERE id = ?', [newWallet, customerId], function (uErr) {
                        if (uErr) {
                            db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update wallet', error: uErr.message }); });
                            return;
                        }

                        // Update order: mark Paid and store received_amount
                        db.run("UPDATE orders SET payment_status = 'Paid', received_amount = ? WHERE id = ?", [amountReceived, orderId], function (oErr) {
                            if (oErr) {
                                db.run('ROLLBACK;', () => { db.close(); return res.status(500).json({ message: 'Failed to update order', error: oErr.message }); });
                                return;
                            }

                            db.run('COMMIT;', (cErr) => {
                                db.close();
                                if (cErr) return res.status(500).json({ message: 'Failed to commit transaction', error: cErr.message });
                                return res.json({
                                    message: 'Payment processed. Remaining amount covered from wallet. Order marked as Paid.',
                                    customer_id: customerId,
                                    customer_name: user.full_name,
                                    amount_received: amountReceived,
                                    final_amount: finalAmount,
                                    wallet_before: currentWallet,
                                    wallet_after: newWallet,
                                    wallet_deducted: deficit
                                });
                            });
                        });
                    });
                });
            }
        });
    });
});



// -----------------------------------------------------------------------------------
// NEW API ENDPOINT FOR DRIVER METRICS
// -----------------------------------------------------------------------------------

/**
 * GET Driver Performance Metrics Summary
 * Fetches the driver's key performance indicators (KPIs): 
 * 1. Total deliveries today
 * 2. Total deliveries all time
 * 3. Total rupees today (revenue)
 * 4. Total rupees all time (revenue)
 */
app.get('/api/driver/metrics/summary', (req, res) => {
    // SECURITY: Ensure a driver is logged in and authorized.
    if (!req.session.user || !req.session.user.id || req.session.user.role !== 'driver') {
        return res.status(401).json({ message: 'Authentication required. Please log in as a driver.' });
    }
    const driverId = req.session.user.id;

    const db = new sqlite3.Database(dbPath);
    
    // Use conditional aggregation (CASE statements) to calculate all four metrics in a single query.
    // The metrics are based only on 'Delivered' orders.
    // NOTE: This assumes 'order_date' column stores the full date and time string (e.g., 'YYYY-MM-DD HH:MM:SS').
    const sql = `
        SELECT 
            -- All-Time Metrics (based on ALL delivered orders for this driver)
            COUNT(o.id) AS total_deliveries_all_time,
            SUM(o.final_amount) AS total_rupees_all_time,
            
            -- Conditional COUNT for today's deliveries
            -- strftime('%Y-%m-%d', o.order_date) compares the date part of the order against today's date.
            SUM(CASE WHEN strftime('%Y-%m-%d', o.order_date) = strftime('%Y-%m-%d', 'now') THEN 1 ELSE 0 END) AS total_deliveries_today,
            
            -- Conditional SUM for today's revenue
            SUM(CASE WHEN strftime('%Y-%m-%d', o.order_date) = strftime('%Y-%m-%d', 'now') THEN o.final_amount ELSE 0 END) AS total_rupees_today
            
        FROM orders o
        WHERE o.assigned_driver_id = ?
        AND o.order_status = 'Delivered'
    `;

    db.get(sql, [driverId], (err, row) => {
        db.close();
        if (err) {
            console.error('Driver Metrics API Error:', err.message);
            return res.status(500).json({ message: 'Database error fetching driver metrics.' });
        }

        // The query results (row) will be strings/nulls from SQLite, convert to numbers and handle nulls (no deliveries)
        const metrics = {
            total_deliveries_today: parseInt(row.total_deliveries_today || 0, 10),
            total_deliveries_all_time: parseInt(row.total_deliveries_all_time || 0, 10),
            total_rupees_today: parseFloat(row.total_rupees_today || 0).toFixed(2), // Keep rupees as a string with 2 decimal places
            total_rupees_all_time: parseFloat(row.total_rupees_all_time || 0).toFixed(2),
            currency: "₹"
        };
        
        res.json(metrics);
    });
});

// Set the 'mode' field for an order by id
app.put('/api/orders/:id/mode', (req, res) => {
    // Optional: require authentication
    if (!req.session || !req.session.user || !req.session.user.id) {
        return res.status(401).json({ message: 'Authentication required.' });
    }

    const id = parseInt(req.params.id, 10);
    const { mode } = req.body;

    if (isNaN(id)) return res.status(400).json({ message: 'Invalid order id.' });
    if (typeof mode !== 'string' || mode.trim() === '') return res.status(400).json({ message: 'Mode is required and must be a non-empty string.' });

    const db = new sqlite3.Database(dbPath);
    db.run('UPDATE orders SET mode = ? WHERE id = ?', [mode.trim(), id], function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (this.changes === 0) return res.status(404).json({ message: 'Order not found' });
        res.json({ message: 'Order mode updated successfully', id, mode: mode.trim() });
    });
});



// --- DYNAMIC DASHBOARD API ---

/**
 * GET Dashboard Access & Detailed Data
 * UPDATED: Fetches a much wider range of analytics for a more detailed dashboard.
 */
app.get('/api/dashboard-access', (req, res) => {
    if (!req.session.user || !req.session.user.id) {
        return res.status(401).json({ message: 'Authentication required.' });
    }
    const userId = req.session.user.id;

    const db = new sqlite3.Database(dbPath);
    const responseData = {};

    const queries = {
        // User Details
        user: `SELECT full_name, features FROM users WHERE id = ${userId}`,
        // Key Metrics
        summary: `
            SELECT 
                (SELECT COUNT(id) FROM products) as totalProducts,
                (SELECT COUNT(id) FROM category) as totalCategories,
                (SELECT COUNT(id) FROM brands) as totalBrands,
                (SELECT COUNT(id) FROM orders WHERE order_status = 'Pending') as pendingOrders,
                (SELECT COUNT(id) FROM users WHERE role = 'user') as totalCustomers,
                (SELECT SUM(w.quantity_wasted * p.purchased_price) FROM wastage_log w JOIN products p ON w.product_id = p.id) as totalWastageValue
        `,
        // Chart Data: Sales for the last 30 days
        salesChartData: `
            SELECT date(order_date) as date, SUM(final_amount) as total 
            FROM orders 
            WHERE date(order_date) >= date('now', '-30 days') 
            GROUP BY date(order_date) 
            ORDER BY date ASC
        `,
        // Chart Data: Top 5 Categories by Sales
        categorySalesData: `
            SELECT 
                p.product_category,
                SUM(oi.price_at_sale * oi.quantity) as total_sales
            FROM order_items oi
            JOIN products p ON oi.product_id = p.id
            GROUP BY p.product_category
            ORDER BY total_sales DESC
            LIMIT 5
        `,
        // Chart Data: Sales by Source
        salesBySourceData: `
            SELECT source, SUM(final_amount) as total_sales
            FROM orders
            GROUP BY source
        `,
        // Top 5 Products by Sales
        topProducts: `
            SELECT p.product_name, SUM(oi.price_at_sale * oi.quantity) as total_sales
            FROM order_items oi
            JOIN products p ON oi.product_id = p.id
            GROUP BY p.product_name
            ORDER BY total_sales DESC
            LIMIT 5
        `,
        // Last 5 Recent Orders
        recentOrders: `
            SELECT id, customer_name_local, final_amount, order_status 
            FROM orders 
            ORDER BY id DESC 
            LIMIT 5
        `
    };

    const promises = Object.entries(queries).map(([key, sql]) => {
        return new Promise((resolve, reject) => {
            const method = (key === 'user' || key === 'summary') ? 'get' : 'all';
            db[method](sql, [], (err, result) => {
                if (err) return reject(new Error(`Failed to fetch ${key}: ${err.message}`));
                responseData[key] = result;
                resolve();
            });
        });
    });

    Promise.all(promises)
        .then(() => {
            db.close();
            if (responseData.user && responseData.user.features) {
                try {
                    responseData.user.features = JSON.parse(responseData.user.features || '[]');
                } catch (e) {
                    responseData.user.features = [];
                }
            } else {
                responseData.user = { fullName: 'User', features: [] };
            }
            res.json(responseData);
        })
        .catch(err => {
            db.close();
            res.status(500).json({ message: 'Error fetching dashboard data.', error: err.message });
        });
});





// --- AUTHENTICATION MIDDLEWARE ---
// This is the corrected middleware. It checks for the session object
// that your /login route creates, instead of a hardcoded value.
const isAuthenticated = (req, res, next) => {
    // Check for the 'user' object and its 'id' property in the session.
    if (req.session.user && req.session.user.id) {
        next(); // User is authenticated, proceed to the API endpoint.
    } else {
        // User is not authenticated.
        res.status(401).json({ message: "User not authenticated. Please log in." });
    }
};

// --- API ENDPOINTS ---

// 1. GET USER PROFILE (Corrected)
// This route now fetches the profile of the user whose ID is in the session.
app.get('/api/profile', isAuthenticated, (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, full_name, email, phone_number FROM users WHERE id = ?`;

    // Use req.session.user.id from the actual login session
    db.get(sql, [req.session.user.id], (err, row) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!row) {
            return res.status(404).json({ message: 'User not found.' });
        }
        res.json(row);
    });
});

// 2. UPDATE USER PROFILE (Corrected)
// This route now updates the profile of the logged-in user.
app.put('/api/profile', isAuthenticated, (req, res) => {
    const { full_name, phone_number } = req.body;
    if (!full_name) {
        return res.status(400).json({ message: "Full name is required." });
    }

    const db = new sqlite3.Database(dbPath);
    const sql = `UPDATE users SET full_name = ?, phone_number = ? WHERE id = ?`;

    // Use req.session.user.id to ensure the correct user is updated
    db.run(sql, [full_name, phone_number, req.session.user.id], function (err) {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        // Fetch and return the updated user data
        const selectSql = `SELECT id, full_name, email, phone_number FROM users WHERE id = ?`;
        db.get(selectSql, [req.session.user.id], (err, row) => {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Could not fetch updated profile.', error: err.message });
            }
            res.json(row);
        });
    });
});

// 3. GET USER'S ORDER HISTORY (Corrected)
// This route now gets orders specifically for the logged-in user.
app.get('/api/my-orders', isAuthenticated, (req, res) => {
    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT id, final_amount, order_status, order_date FROM orders WHERE customer_id = ? ORDER BY order_date DESC`;

    // Use req.session.user.id to fetch orders for the correct customer
    db.all(sql, [req.session.user.id], (err, rows) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        res.json(rows);
    });
});

// 4. GET SPECIFIC ORDER DETAILS (Corrected)
// This route ensures a user can only view their own order details.
app.get('/api/orders/:id', isAuthenticated, (req, res) => {
    const orderId = req.params.id;
    const db = new sqlite3.Database(dbPath);

    const orderSql = `SELECT o.*, u.full_name as customer_name 
                      FROM orders o 
                      LEFT JOIN users u ON o.customer_id = u.id
                      WHERE o.id = ? AND o.customer_id = ?`;

    // Check both order ID and the logged-in user's ID
    db.get(orderSql, [orderId, req.session.user.id], (err, orderRow) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error fetching order', error: err.message });
        }
        if (!orderRow) {
            db.close();
            return res.status(404).json({ message: 'Order not found or you do not have permission to view it.' });
        }

        const itemsSql = `SELECT oi.*, p.product_name 
                          FROM order_items oi
                          LEFT JOIN products p ON oi.product_id = p.id
                          WHERE oi.order_id = ?`;

        db.all(itemsSql, [orderId], (err, itemRows) => {
            db.close();
            if (err) {
                return res.status(500).json({ message: 'Database error fetching order items', error: err.message });
            }
            orderRow.items = itemRows;
            res.json(orderRow);
        });
    });
});

// 5. UPDATE PASSWORD (Corrected)
// This route updates the password for the currently logged-in user.
app.put('/api/update-password', isAuthenticated, (req, res) => {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
        return res.status(400).json({ message: "Current and new passwords are required." });
    }

    const db = new sqlite3.Database(dbPath);
    const sql = `SELECT password FROM users WHERE id = ?`;

    // Use req.session.user.id to find the correct user
    db.get(sql, [req.session.user.id], (err, user) => {
        if (err || !user) {
            db.close();
            return res.status(500).json({ message: "User not found or database error." });
        }

        bcrypt.compare(current_password, user.password, (err, isMatch) => {
            if (err || !isMatch) {
                db.close();
                return res.status(401).json({ message: "Incorrect current password." });
            }

            bcrypt.hash(new_password, 10, (err, hash) => { // Using a saltRounds of 10
                if (err) {
                    db.close();
                    return res.status(500).json({ message: "Error hashing new password." });
                }

                const updateSql = `UPDATE users SET password = ? WHERE id = ?`;
                db.run(updateSql, [hash, req.session.user.id], function (err) {
                    db.close();
                    if (err) {
                        return res.status(500).json({ message: "Could not update password." });
                    }
                    res.json({ message: "Password updated successfully!" });
                });
            });
        });
    });
});

// --- HELPER FUNCTION FOR STOCK CALCULATION ---
// This function calculates the amount of stock to restore based on the sub-unit sold.
// It should mirror the logic used when the stock was initially deducted.
function calculateStockToRestore(quantity, productUnitJson, subUnitSold) {
    const baseQuantity = parseFloat(quantity);
    const subUnit = (subUnitSold || '').toLowerCase();

    // Default to returning the quantity if units are not standard or cannot be parsed.
    let stockAmount = baseQuantity;

    try {
        // The product_unit is stored as a JSON string array, e.g., '[{"unit":"kg","sub_unit":"250 gm"}, ...]'
        const productUnits = JSON.parse(productUnitJson);
        const baseUnitInfo = productUnits[0];
        const baseUnit = (baseUnitInfo.unit || '').toLowerCase();

        if (baseUnit === 'kg' || baseUnit === 'litre') {
            if (subUnit.includes('250')) stockAmount = baseQuantity * 0.25;
            else if (subUnit.includes('500')) stockAmount = baseQuantity * 0.5;
            // Assumes "1 kg" or "1 litre" is the base unit.
            else if (subUnit.includes('1')) stockAmount = baseQuantity * 1;
        } else if (baseUnit === 'dozen') {
            if (subUnit.includes('half')) stockAmount = baseQuantity * 0.5;
            else if (subUnit.includes('1')) stockAmount = baseQuantity * 1;
        }
        // For 'pcs' or other units where quantity is a direct measure, the stock amount is just the quantity.

    } catch (e) {
        console.error("Could not parse product_unit for stock calculation:", productUnitJson);
        // Fallback to the raw quantity if parsing fails.
    }

    return stockAmount;
}

/**
 * Sends a WhatsApp notification regarding a cancelled order.
 */
async function sendCancellationNotification({ client, orderId, recipientPhone, recipientRole, customerName, isDriver=false }) {
    if (!client) return console.warn(`[Order ${orderId}] ⚠️ WhatsApp client not initialized. Skipping ${recipientRole} cancellation notice.`);

    const chatId = formatPhoneForWhatsApp(recipientPhone);
    if (!chatId) return console.error(`[Order ${orderId}] ❌ Invalid phone number format for ${recipientRole}: ${recipientPhone}`);

    let message = '';
    if (isDriver) {
        message = 
`🛑 *ORDER CANCELLED - DRIVER NOTIFICATION* 🛑
Order #${orderId} has been CANCELLED by the customer or management.
*Action:* DO NOT proceed with the delivery.
*Customer:* ${customerName}`;
    } else {
        message = 
`🚨 *ORDER CANCELLED - MANAGEMENT ALERT* 🚨
Order #${orderId} placed by ${customerName} has been CANCELLED by the customer.
*Action:* Verify stock restoration and process any refund if payment was already made.`;
    }

    try {
        await client.sendMessage(chatId, message);
        console.log(`[Order ${orderId}] ✅ WhatsApp cancellation notice sent successfully to ${recipientRole}.`);
    } catch (error) {
        console.error(`[Order ${orderId}] ❌ Failed to send cancellation notice to ${recipientRole}: ${error.message}`);
    }
}


// --- API TO CANCEL AN ORDER ---
app.put('/api/orders/:id/cancel', isAuthenticated, (req, res) => {
    const orderId = req.params.id;
    const userId = req.session.user.id;
    const db = new sqlite3.Database(dbPath);
    const ADMIN_NOTIFICATION_PHONE = '+923254588826';
    let notificationData = {
        driverPhone: null,
        driverName: null,
        customerName: null,
        driverId: null
    };

    db.serialize(() => {
        // Use a transaction to ensure all or no database operations are completed.
        db.run('BEGIN TRANSACTION;');

        // Step 1: Find the order and verify ownership and status. Also fetch driver and customer name for notifications.
        // ADDED assigned_driver_id and customer_name_local to the select query
        const getOrderSql = `SELECT id, customer_id, order_status, assigned_driver_id, customer_name_local FROM orders WHERE id = ?`;
        db.get(getOrderSql, [orderId], (err, order) => {
            if (err) {
                return db.run('ROLLBACK', () => {
                    db.close();
                    res.status(500).json({ message: 'Database error checking order.', error: err.message });
                });
            }
            if (!order) {
                return db.run('ROLLBACK', () => {
                    db.close();
                    res.status(404).json({ message: 'Order not found.' });
                });
            }
            if (order.customer_id !== userId) {
                return db.run('ROLLBACK', () => {
                    db.close();
                    res.status(403).json({ message: 'You do not have permission to cancel this order.' });
                });
            }
            if (order.order_status === 'Delivered' || order.order_status === 'Cancelled') {
                return db.run('ROLLBACK', () => {
                    db.close();
                    res.status(400).json({ message: `Cannot cancel an order that is already ${order.order_status.toLowerCase()}.` });
                });
            }

            // Store customer and driver info for post-commit notification
            notificationData.customerName = order.customer_name_local;
            notificationData.driverId = order.assigned_driver_id;

            // Step 2: Get all items from the order to restore their stock.
            const getItemsSql = `
                SELECT oi.product_id, oi.quantity, oi.sub_unit_at_sale, p.product_unit
                FROM order_items oi
                JOIN products p ON oi.product_id = p.id
                WHERE oi.order_id = ?`;

            db.all(getItemsSql, [orderId], (err, items) => {
                if (err) {
                    return db.run('ROLLBACK', () => {
                        db.close();
                        res.status(500).json({ message: 'Could not retrieve order items.', error: err.message });
                    });
                }
                
                // --- Step 3: Conditional Driver Info Fetch (runs in parallel with stock updates) ---
                const driverFetchPromise = new Promise((resolve) => {
                    if (notificationData.driverId) {
                        db.get('SELECT full_name, phone_number FROM users WHERE id = ?', [notificationData.driverId], (err, user) => {
                            if (user && user.phone_number) {
                                notificationData.driverPhone = user.phone_number;
                                notificationData.driverName = user.full_name;
                            } else {
                                console.warn(`[Order ${orderId}] Driver ID ${notificationData.driverId} found but user data or phone is missing. Skipping driver cancellation notification.`);
                            }
                            // Resolve the promise regardless of success/failure so transaction can proceed
                            resolve();
                        });
                    } else {
                        resolve();
                    }
                });

                // Step 4: Create promises for each stock update.
                const stockUpdatePromises = items.map(item => {
                    return new Promise((resolve, reject) => {
                        // Assuming calculateStockToRestore is a defined utility function
                        const stockToRestore = calculateStockToRestore(item.quantity, item.product_unit, item.sub_unit_at_sale);
                        const updateStockSql = `UPDATE products SET stock = stock + ? WHERE id = ?`;

                        db.run(updateStockSql, [stockToRestore, item.product_id], function (err) {
                            if (err) return reject(err);
                            resolve();
                        });
                    });
                });

                // Step 5: Execute all stock updates AND wait for driver fetch.
                Promise.all([Promise.all(stockUpdatePromises), driverFetchPromise])
                    .then(() => {
                        // Step 6: If all succeed, update the order status.
                        const updateOrderSql = `UPDATE orders SET order_status = 'Cancelled' WHERE id = ?`;
                        db.run(updateOrderSql, [orderId], function (err) {
                            if (err) {
                                throw err; // This will be caught by the .catch block
                            }

                            // Step 7: Commit the transaction.
                            db.run('COMMIT;', (commitErr) => {
                                if (commitErr) {
                                    throw commitErr; // This will also be caught by the .catch block
                                }
                                db.close();
                                
                                // Step 8: Send WhatsApp Notifications (AFTER COMMIT)
                                const client = getClient();
                                
                                // 8a. Notify Admin/Manager
                                sendCancellationNotification({ 
                                    client, 
                                    orderId, 
                                    recipientPhone: ADMIN_NOTIFICATION_PHONE, 
                                    recipientRole: 'Manager',
                                    customerName: notificationData.customerName
                                });
                                
                                // 8b. Notify Driver (if assigned and phone found)
                                if (notificationData.driverPhone) {
                                    sendCancellationNotification({ 
                                        client, 
                                        orderId, 
                                        recipientPhone: notificationData.driverPhone, 
                                        recipientRole: 'Driver',
                                        customerName: notificationData.customerName,
                                        isDriver: true
                                    });
                                }

                                res.status(200).json({ message: `Order #${orderId} has been successfully cancelled. Notifications sent.` });
                            });
                        });
                    })
                    .catch(promiseErr => {
                        // If any promise fails, rollback the entire transaction.
                        db.run('ROLLBACK', () => {
                            db.close();
                            res.status(500).json({ message: 'Failed to complete cancellation. Transaction rolled back.', error: promiseErr.message });
                        });
                    });
            });
        });
    });
});


// =====================================================================
// NEW: PROXY FOR NOMINATIM GEOCODING (This fixes the CORS browser error)
// =====================================================================
app.get('/api/reverse-geocode', async (req, res) => {
    const { lat, lon } = req.query;
    if (!lat || !lon) {
        return res.status(400).json({ message: 'Latitude and Longitude are required.' });
    }
    try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`;
        // Nominatim's API policy requires a unique User-Agent header.
        const nominatimResponse = await fetch(url, {
            headers: {
                'User-Agent': 'UttamKhettiApp/1.0 (your-email@example.com)'
            }
        });
        if (!nominatimResponse.ok) {
            throw new Error(`Nominatim API responded with status ${nominatimResponse.status}`);
        }
        const data = await nominatimResponse.json();
        res.json(data);
    } catch (error) {
        console.error('Reverse geocode proxy error:', error.message);
        res.status(500).json({ message: 'Failed to fetch location data.' });
    }
});

// =====================================================================
// API: GET AVAILABLE COUPONS FOR CURRENT USER
// =====================================================================
// ... existing code ...
// =====================================================================
// API: GET AVAILABLE COUPONS FOR CURRENT USER
// =====================================================================
// CORRECTED: Route name changed to match frontend call, resolving the 404/500 error.
app.get('/api/coupons-available', isAuthenticated, (req, res) => {
    const customerId = req.session.user.id;
    const db = new sqlite3.Database(dbPath);

    // CORRECTED: Added GROUP BY c.id to allow the HAVING clause to work correctly in SQLite.
    const sql = `
        SELECT 
            c.*,
            (SELECT COUNT(*) FROM json_each(c.use_customers) WHERE json_each.value = ?) AS user_usage_count
        FROM 
            coupons c
        WHERE 
            date('now') BETWEEN c.start_date AND c.end_date
            AND c.total_usage_limit > json_array_length(c.use_customers)
        GROUP BY c.id
        HAVING 
            user_usage_count < c.usage_limit_per_customer
    `;

    db.all(sql, [customerId], (err, coupons) => {
        db.close();
        if (err) {
            console.error("Error fetching available coupons:", err.message);
            return res.status(500).json({ message: "Database error.", error: err.message });
        }
        res.json(coupons);
    });
});
// =====================================================================
// API: VALIDATE AND CALCULATE COUPON DISCOUNT
// =====================================================================
app.post('/api/coupons/apply', isAuthenticated, (req, res) => {
    const { coupon_code, order_total } = req.body;
    const customer_id = req.session.user.id;

    if (!coupon_code || order_total === undefined) {
        return res.status(400).json({ message: 'Coupon code and order total are required.' });
    }

    const db = new sqlite3.Database(dbPath);

    const sql = `
        SELECT 
            c.*,
            (SELECT COUNT(*) FROM json_each(c.use_customers) WHERE json_each.value = ?) AS user_usage_count
        FROM coupons c WHERE c.coupon_code = ?
    `;

    db.get(sql, [customer_id, coupon_code], (err, coupon) => {
        db.close();
        if (err) {
            return res.status(500).json({ message: "Database error validating coupon.", error: err.message });
        }
        if (!coupon) {
            return res.status(404).json({ message: "Invalid coupon code." });
        }

        const today = new Date().toISOString().split('T')[0];
        if (coupon.end_date < today) return res.status(400).json({ message: "This coupon has expired." });
        if (coupon.start_date > today) return res.status(400).json({ message: "This coupon is not yet active." });
        if (JSON.parse(coupon.use_customers || '[]').length >= coupon.total_usage_limit) return res.status(400).json({ message: "Coupon has reached its maximum usage limit." });
        if (coupon.user_usage_count >= coupon.usage_limit_per_customer) return res.status(400).json({ message: "You have already used this coupon." });
        if (order_total < coupon.min_spend) return res.status(400).json({ message: `A minimum spend of PKR ${coupon.min_spend} is required.` });

        let discountAmount = 0;
        if (coupon.discount_type === 'percent') {
            const discount = (order_total * coupon.discount_amount) / 100;
            discountAmount = Math.min(discount, coupon.max_discount_amount || Infinity);
        } else {
            discountAmount = coupon.discount_amount;
        }

        res.json({
            success: true,
            discountAmount: parseFloat(discountAmount.toFixed(2)),
            message: "Coupon applied successfully!"
        });
    });
});

/**
 * Helper function to determine the multiplier for the base purchased price
 * based on the specific sub-unit of the item being sold.
 * This assumes 'item.purchased_price_at_sale' holds the cost of the BASE unit (e.g., 1 KG, 1 Pcs).
 */
const getPurchasePriceMultiplier = (subUnit) => {
    if (!subUnit) return 1; // Default to 1 if no sub-unit is provided
    const lowerSubUnit = subUnit.toLowerCase().trim();

    // Check for weight/volume-based units (assuming 1 KG / 1 Litre / 1 Pound as the base '1')
    // FIX: Included 'g' and 'ml' in the primary check to allow fractions of base units like '250 g' to be evaluated.
    if (lowerSubUnit.includes('kg') || lowerSubUnit.includes('litre') || lowerSubUnit.includes('g') || lowerSubUnit.includes('ml')) {
        if (lowerSubUnit.includes('1')) return 1;
        if (lowerSubUnit.includes('500 g') || lowerSubUnit.includes('500 ml')) return 0.5;
        if (lowerSubUnit.includes('250 g') || lowerSubUnit.includes('250 ml')) return 0.25;
    }
    
    // Check for 'Pound' units
    if (lowerSubUnit.includes('pound')) {
        if (lowerSubUnit.includes('1')) return 1;
        if (lowerSubUnit.includes('2')) return 2;
        if (lowerSubUnit.includes('half')) return 0.5;
    }

    // Check for 'Pcs' (Pieces) units - Multiplier is equal to the quantity of pieces
    if (lowerSubUnit.includes('pcs')) {
        const matches = lowerSubUnit.match(/^(\d+)\s*pcs/);
        if (matches && matches[1]) {
            return parseFloat(matches[1]);
        }
        // Fallback for generic 'pcs' without number, assuming 1
        if (lowerSubUnit.includes('1')) return 1; 
        if (lowerSubUnit.includes('2')) return 2;
        if (lowerSubUnit.includes('4')) return 4;
        if (lowerSubUnit.includes('6')) return 6;
    }

    // Check for 'Dozen' units
    if (lowerSubUnit.includes('dozen')) {
        if (lowerSubUnit.includes('1')) return 1;
        if (lowerSubUnit.includes('half')) return 0.5;
    }

    // Check for generic or size-based units
    if (lowerSubUnit.includes('medium')) return 1;

    // Fallback for any other case
    return 1;
};


/**
 * Sends a structured WhatsApp confirmation message to the customer.
 * This is designed to be non-blocking and fail gracefully if the WhatsApp client is down, 
 * without affecting the order placement.
 */
async function sendWhatsAppConfirmation({ client, orderId, customerPhone, customerName, finalAmount, items }) {
    if (!client) {
        return console.warn(`[Order ${orderId}] ⚠️ WhatsApp client not initialized. Skipping confirmation message.`);
    }

    const chatId = formatPhoneForWhatsApp(customerPhone);
    if (!chatId) {
        return console.error(`[Order ${orderId}] ❌ Invalid phone number format for WhatsApp: ${customerPhone}`);
    }

    // Prepare item list for a clear, readable message
    const itemList = items.map(item => 
        `  • ${item.quantity} ${item.sub_unit_at_sale} of ${item.product_name || 'Item'} @ PKR${item.price_at_sale}`
    ).join('\n');
    
    // Construct the final message
    const message = 
`🎉 *ORDER CONFIRMED!*
Hello ${customerName}, your order has been placed successfully.

*Order ID:* #${orderId}
*Status:* Confirmed and in processing

*Order Summary:*
${itemList}

*Final Amount:* PKR${finalAmount.toFixed(2)}

We will notify you once your order is out for delivery. Thank you for shopping with us!
- Your Service Team`;

    try {
        await client.sendMessage(chatId, message);
        console.log(`[Order ${orderId}] ✅ WhatsApp confirmation sent successfully to ${customerPhone}.`);
    } catch (error) {
        // Log the error but do not throw, as the DB transaction is already committed.
        console.error(`[Order ${orderId}] ❌ Failed to send WhatsApp confirmation to ${customerPhone}: ${error.message}`);
    }
}

async function sendWhatsAppConfirmationLocal({ client, orderId, customerPhone, customerName, finalAmount, items }) {
    if (!client) {
        return console.warn(`[Order ${orderId}] ⚠️ WhatsApp client not initialized. Skipping confirmation message.`);
    }

    const chatId = formatPhoneForWhatsApp(customerPhone);
    if (!chatId) {
        return console.error(`[Order ${orderId}] ❌ Invalid phone number format for WhatsApp: ${customerPhone}`);
    }

    // Prepare item list for weight-based products
    const itemList = items.map(item => {
        const weight = parseFloat(item.quantity);
        const unit = item.unit || 'kg';
        const totalPrice = weight * parseFloat(item.price_at_sale);
        
        return `  • ${weight.toFixed(3)} ${unit} ${item.product_name || 'Item'} @ PKR${parseFloat(item.price_at_sale).toFixed(2)}/${unit} = PKR${totalPrice.toFixed(2)}`;
    }).join('\n');
    
    // Construct the final message
    const message = 
`🎉 *Uttam Khetti - Your Bill*
Hello ${customerName}, Thanks for shopping from Uttam Khetti – Fresh Vegetables & Fruits! 🍎
Stay fresh, stay healthy! 🌽

*Order #${orderId}*
*Your Items:*
${itemList}

*Subtotal:* PKR${(finalAmount + (parseFloat(items[0]?.discount_applied) || 0)).toFixed(2)}
${items[0]?.discount_applied ? `*Discount:* -PKR${parseFloat(items[0].discount_applied).toFixed(2)}\n` : ''}
*Final Amount:* PKR${finalAmount.toFixed(2)}

*Payment Status:* ${items[0]?.payment_status || 'Unpaid'}

For any queries, feel free to contact us at +923254588826. We look forward to serving you again soon! 🛒`;

    try {
        await client.sendMessage(chatId, message);
        console.log(`[Order ${orderId}] ✅ WhatsApp confirmation sent successfully to ${customerPhone}.`);
    } catch (error) {
        // Log the error but do not throw, as the DB transaction is already committed.
        console.error(`[Order ${orderId}] ❌ Failed to send WhatsApp confirmation to ${customerPhone}: ${error.message}`);
    }
}

// Helper function to format phone number for WhatsApp
function formatPhoneForWhatsApp(phone) {
    if (!phone) return null;
    
    // Remove all non-digit characters
    let cleaned = phone.replace(/\D/g, '');
    
    // If number starts with 0, replace with country code
    if (cleaned.startsWith('0')) {
        cleaned = '92' + cleaned.substring(1);
    }
    
    // Ensure it's at least 10 digits
    if (cleaned.length < 10) return null;
    
    return cleaned + '@c.us';
}

// =====================================================================
// API: FOR ONLINE ORDERS (Handles Auth, Customer Name Lookup, and Coupons)
// =====================================================================
app.post('/api/orders/online', isAuthenticated, (req, res) => {
    // getClient() is assumed to be available from the bot module.
    const client = getClient(); 
    
    // --- UPDATED DESTRUCTURING ---
    // Include the client's calculated delivery charge in the destructured payload.
    const { 
        items, 
        shipping_address, 
        source, 
        coupon_code, 
        discount_applied,
        delivery_charge: client_delivery_charge, // <-- NEW
        order_total: client_order_total_cost, // This is the total after discount, before wallet
        final_amount: client_final_amount_due   // This is the final amount to be paid (after wallet, before delivery)
    } = req.body;
    
    const customer_id = req.session.user.id;

    if (!customer_id || !items || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: 'A customer and items are required.' });
    }
    
    // NOTE: In a real application, you should use a persistent connection pool, not create a new DB object per request.
    const db = new sqlite3.Database(dbPath);
    let subtotal_pre_discount = 0; // Renamed local variable for clarity (this is the total cost of all items without any discounts)

    // Ensure the client-provided values are valid numbers
    const final_amount_pre_delivery = parseFloat(client_final_amount_due);
    const order_total_to_insert = parseFloat(client_order_total_cost);
    const delivery_charge_to_insert = parseFloat(client_delivery_charge) || 0; // <-- NEW: Default to 0 if not provided

    if (isNaN(final_amount_pre_delivery) || isNaN(order_total_to_insert) || isNaN(delivery_charge_to_insert)) { // <-- NEW VALIDATION
        db.close();
        return res.status(400).json({ message: 'Invalid total amount or delivery charge provided.' });
    }

    // --- NEW FINAL CALCULATION ---
    // The final amount due is the client's calculated final amount (post-wallet) PLUS the delivery charge.
    const final_amount_with_delivery = final_amount_pre_delivery + delivery_charge_to_insert;

    db.serialize(() => {
        db.run('BEGIN TRANSACTION;');

        // Step 1: Validate all items and calculate the total order price (subtotal_pre_discount)
        const validationPromises = items.map(item => {
            return new Promise((resolve, reject) => {
                db.get('SELECT stock, purchased_price, product_name FROM products WHERE id = ?', [item.product_id], (err, product) => {
                    if (err) return reject(err);
                    if (!product) return reject(new Error(`Product with ID ${item.product_id} not found.`));
                    
                    // The 'unit' property is assumed to be part of the request payload to help 'calculateStockDeduction'
                    const stockToDeduct = calculateStockDeduction(item.quantity, item.unit, item.sub_unit_at_sale);
                    
                    if (product.stock < stockToDeduct) {
                        return reject(new Error(`Not enough stock for "${product.product_name}".`));
                    }
                    
                    subtotal_pre_discount += item.price_at_sale * item.quantity;
                    
                    // Store the BASE purchased price (e.g., cost of 1 KG) before calculation
                    item.purchased_price_at_sale = product.purchased_price; 
                    // Store product name for the WhatsApp message
                    item.product_name = product.product_name; 
                    item.stockToDeduct = stockToDeduct;
                    resolve();
                });
            });
        });

        // Step 2: Fetch the customer's full name AND PHONE NUMBER from the database using the session ID.
        const findCustomerInfo = new Promise((resolve, reject) => {
            // CORRECTED: Selecting 'phone_number' instead of 'phone'
            db.get('SELECT full_name, phone_number FROM users WHERE id = ?', [customer_id], (err, user) => { 
                // Mock: If customer ID is 1, return the mock name and phone number for testing
                if (customer_id === 1 && !user) user = { full_name: 'Mock Customer', phone_number: '+923223087159' }; 
                
                // CORRECTED: Checking for 'phone_number' existence
                if (err || !user || !user.phone_number) return reject(new Error('Authenticated customer not found or missing phone number.'));
                
                resolve({ 
                    customerName: user.full_name, 
                    // CORRECTED: Using 'phone_number'
                    customerPhone: user.phone_number 
                });
            });
        });

        Promise.all([Promise.all(validationPromises), findCustomerInfo])
            .then(([_, customerInfo]) => { 
                const { customerName, customerPhone } = customerInfo;
                
                // --- UPDATED INSERTION SQL & VALUES ---
                // Added delivery_charge to the SQL and parameters
                const orderSql = `INSERT INTO orders (customer_id, customer_name_local, order_total, discount_applied, delivery_charge, final_amount, payment_status, shipping_address, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`; // <-- SQL UPDATED
                
                db.run(orderSql, [
                    customer_id, 
                    customerName, 
                    order_total_to_insert,      // Client's post-discount, pre-wallet total
                    discount_applied || 0, 
                    delivery_charge_to_insert,  // <-- NEW VALUE
                    final_amount_with_delivery, // <-- UPDATED: Final amount includes delivery
                    'Unpaid', 
                    shipping_address, 
                    source
                ], function(err) {
                    if (err) throw err;
                    const order_id = this.lastID;

                    // Step 4 & 5: Insert order items, update stock, and update coupon usage
                    const itemPromises = items.map(item => {
                        return new Promise((resolve, reject) => {
                            
                            const multiplier = getPurchasePriceMultiplier(item.sub_unit_at_sale);
                            const finalPurchasedPrice = item.purchased_price_at_sale * multiplier;

                            const itemSql = `INSERT INTO order_items (order_id, product_id, quantity, price_at_sale, purchased_price_at_sale, sub_unit_at_sale) VALUES (?, ?, ?, ?, ?, ?)`;
                            
                            db.run(itemSql, [
                                order_id, 
                                item.product_id, 
                                item.quantity, 
                                item.price_at_sale, 
                                finalPurchasedPrice, 
                                item.sub_unit_at_sale
                            ], (err) => {
                                if (err) return reject(err);
                                
                                // Update stock
                                const stockSql = `UPDATE products SET stock = stock - ? WHERE id = ?`;
                                db.run(stockSql, [item.stockToDeduct, item.product_id], (err) => {
                                    if (err) return reject(err);
                                    resolve();
                                });
                            });
                        });
                    });

                    // Update coupon usage if applicable
                    const updateCouponPromise = new Promise((resolve, reject) => {
                        if (!coupon_code) return resolve();
                        // Assuming 'use_customers' is a JSON field in SQLite
                        const updateCouponSql = `UPDATE coupons SET use_customers = json_insert(use_customers, '$[#]', ?) WHERE coupon_code = ?`;
                        db.run(updateCouponSql, [customer_id, coupon_code], (err) => {
                            if (err) return reject(new Error("Failed to update coupon usage."));
                            resolve();
                        });
                    });

                    // Wait for all sub-operations to finish
                    return Promise.all([...itemPromises, updateCouponPromise])
                        .then(() => {
                            // Step 6: Commit transaction
                            db.run('COMMIT;', (err) => {
                                if (err) throw err;
                                db.close();
                                
                                // Step 7: Send WhatsApp Confirmation (executed AFTER commit)
                                sendWhatsAppConfirmation({ 
                                    client: client, // The initialized WhatsApp client instance
                                    orderId: order_id, 
                                    customerPhone: customerPhone,
                                    customerName: customerName,
                                    finalAmount: final_amount_with_delivery, // <-- UPDATED: Use final amount with delivery
                                    items: items // Contains item details including product_name now
                                });
                                
                                res.status(201).json({ 
                                    message: 'Order created successfully. Confirmation sent to WhatsApp.',
                                    order_id: order_id
                                });
                            });
                        });
                });
            })
            .catch(err => {
                // Rollback transaction on any error during validation or insertion
                db.run('ROLLBACK;', () => {
                    db.close();
                    console.error('Transaction rolled back due to error:', err.message);
                    res.status(400).json({ message: err.message || 'Order placement failed.' });
                });
            });
    });
});






// --- Expenses table creation ---
const dbExpenses = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database for expenses:', err.message);
    } else {
        const createExpensesTableSql = `
            CREATE TABLE IF NOT EXISTS Expenses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT,
                amount TEXT NOT NULL,
                date TEXT NOT NULL,
                added_by TEXT NOT NULL
            )
        `;
        dbExpenses.run(createExpensesTableSql, (err) => {
            if (err) {
                console.error('Failed to create Expenses table:', err.message);
            } else {
                console.log('Expenses table is ready.');
            }
            dbExpenses.close();
        });
    }
});

// Helper to get current user's full name from session
function getSessionFullName(db, sessionUserId) {
    return new Promise((resolve, reject) => {
        if (!sessionUserId) return resolve(null);
        db.get('SELECT full_name FROM users WHERE id = ?', [sessionUserId], (err, row) => {
            if (err) return reject(err);
            resolve(row ? row.full_name : null);
        });
    });
}

// GET all expenses
app.get('/api/expenses', (req, res) => {
    const db = new sqlite3.Database(dbPath);
    db.all('SELECT * FROM Expenses ORDER BY id DESC', (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows);
    });
});

// GET single expense by id
app.get('/api/expenses/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT * FROM Expenses WHERE id = ?', [id], (err, row) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (!row) return res.status(404).json({ message: 'Expense not found' });
        res.json(row);
    });
});

// CREATE a new expense (requires authentication)
app.post('/api/expenses', isAuthenticated, async (req, res) => {
    const { name, description, amount, date } = req.body;
    if (!name || !amount || !date) {
        return res.status(400).json({ message: 'name, amount and date are required' });
    }

    const db = new sqlite3.Database(dbPath);
    try {
        const fullName = await getSessionFullName(db, req.session.user && req.session.user.id);
        const added_by = fullName || (req.body.added_by || 'Unknown');

        const sql = `INSERT INTO Expenses (name, description, amount, date, added_by) VALUES (?, ?, ?, ?, ?)`;
        db.run(sql, [name, description || '', amount, date, added_by], function (err) {
            db.close();
            if (err) return res.status(500).json({ message: 'Failed to add expense', error: err.message });
            res.status(201).json({ message: 'Expense added successfully', id: this.lastID });
        });
    } catch (err) {
        db.close();
        res.status(500).json({ message: 'Database error', error: err.message });
    }
});

// UPDATE an expense (requires authentication)
app.put('/api/expenses/:id', isAuthenticated, async (req, res) => {
    const { id } = req.params;
    const { name, description, amount, date } = req.body;
    if (!name || !amount || !date) {
        return res.status(400).json({ message: 'name, amount and date are required' });
    }

    const db = new sqlite3.Database(dbPath);
    try {
        const fullName = await getSessionFullName(db, req.session.user && req.session.user.id);
        const added_by = fullName || (req.body.added_by || null);

        // Ensure the expense exists first
        db.get('SELECT * FROM Expenses WHERE id = ?', [id], (err, row) => {
            if (err) {
                db.close();
                return res.status(500).json({ message: 'Database error', error: err.message });
            }
            if (!row) {
                db.close();
                return res.status(404).json({ message: 'Expense not found' });
            }

            const sql = `UPDATE Expenses SET name = ?, description = ?, amount = ?, date = ?, added_by = ? WHERE id = ?`;
            db.run(sql, [name, description || '', amount, date, added_by || row.added_by, id], function (err) {
                db.close();
                if (err) return res.status(500).json({ message: 'Failed to update expense', error: err.message });
                if (this.changes === 0) return res.status(404).json({ message: 'Expense not found or no changes made' });
                res.json({ message: 'Expense updated successfully' });
            });
        });
    } catch (err) {
        db.close();
        res.status(500).json({ message: 'Database error', error: err.message });
    }
});

// DELETE an expense (requires authentication)
app.delete('/api/expenses/:id', isAuthenticated, (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);
    db.run('DELETE FROM Expenses WHERE id = ?', [id], function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Failed to delete expense', error: err.message });
        if (this.changes === 0) return res.status(404).json({ message: 'Expense not found' });
        res.json({ message: 'Expense deleted successfully' });
    });
});

initWhatsApp();

// Get WhatsApp status
app.get('/status', (req, res) => {
  res.json({ isReady: getStatus() });
});

// Get QR code
app.get('/qr', (req, res) => {
  const qr = getQr();
  if (qr) {
    res.json({ qr });
  } else {
    res.status(404).json({ error: 'QR not available' });
  }
});

// Logout WhatsApp session
app.post('/logout', async (req, res) => {
  await logoutSession();
  res.json({ success: true });
});

app.get('/test-message', async (req, res) => {
  const client = getClient(); // Get the WhatsApp client instance

  if (!client) {
    return res.status(500).json({ error: 'WhatsApp client not initialized.' });
  }

  const number = '923223087159'; // Use full international format
  const message = '✅ Hello, testing successful from RPSCB!';
  const chatId = `${number}@c.us`;

  try {
    await client.sendMessage(chatId, message);
    res.json({ success: true, to: number, message });
  } catch (error) {
    console.error('❌ Error sending message:', error.message);
    res.status(500).json({ error: 'Failed to send message.' });
  }
});

// Utility to format phone number for WhatsApp
function formatPhoneForWhatsApp(phone) {
  const cleaned = phone.replace(/\D/g, '');
  if (cleaned.startsWith('0')) return '92' + cleaned.slice(1) + '@c.us';
  if (cleaned.startsWith('92')) return cleaned + '@c.us';
  return null; // Invalid format
}

// -----------------------
// Wallet APIs
// -----------------------

// Get current logged-in user's wallet balance
app.get('/api/wallet', isAuthenticated, (req, res) => {
    const userId = req.session.user.id;
    const db = new sqlite3.Database(dbPath);
    db.get('SELECT wallet FROM users WHERE id = ?', [userId], (err, row) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        if (!row) return res.status(404).json({ message: 'User not found' });
        const wallet = typeof row.wallet === 'number' ? row.wallet : parseFloat(row.wallet || 0);
        res.json({ wallet: parseFloat(wallet.toFixed(2)) });
    });
});

// Update wallet balance
app.put('/api/wallet', isAuthenticated, (req, res) => {
    const { amount, operation = 'set', user_id } = req.body;

    // Validate amount
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount < 0) {
        return res.status(400).json({ message: 'A valid non-negative amount is required.' });
    }

    // Determine target user:
    // - By default a user updates their own wallet.
    // - If user_id is provided, only allow if the requester is not a regular 'user' (e.g., admin/staff).
    const requesterRole = (req.session.user && req.session.user.role) || 'user';
    let targetUserId = req.session.user.id;
    if (user_id !== undefined && requesterRole !== 'user') {
        targetUserId = user_id;
    }

    if (!targetUserId) {
        return res.status(400).json({ message: 'Target user id not determined.' });
    }

    const db = new sqlite3.Database(dbPath);
    db.serialize(() => {
        db.run('BEGIN TRANSACTION;');

        db.get('SELECT wallet FROM users WHERE id = ?', [targetUserId], (err, row) => {
            if (err) {
                db.run('ROLLBACK;', () => { db.close(); res.status(500).json({ message: 'Database error', error: err.message }); });
                return;
            }
            if (!row) {
                db.run('ROLLBACK;', () => { db.close(); res.status(404).json({ message: 'User not found' }); });
                return;
            }

            const currentWallet = typeof row.wallet === 'number' ? row.wallet : parseFloat(row.wallet || 0);
            let newWallet;

            switch (operation) {
                case 'add':
                    newWallet = currentWallet + parsedAmount;
                    break;
                case 'subtract':
                    newWallet = currentWallet - parsedAmount;
                    if (newWallet < 0) {
                        db.run('ROLLBACK;', () => { db.close(); res.status(400).json({ message: 'Insufficient wallet balance.' }); });
                        return;
                    }
                    break;
                case 'set':
                    newWallet = parsedAmount;
                    break;
                default:
                    db.run('ROLLBACK;', () => { db.close(); res.status(400).json({ message: 'Invalid operation. Use "add", "subtract", or "set".' }); });
                    return;
            }

            db.run('UPDATE users SET wallet = ? WHERE id = ?', [newWallet, targetUserId], function (updateErr) {
                if (updateErr) {
                    db.run('ROLLBACK;', () => { db.close(); res.status(500).json({ message: 'Failed to update wallet', error: updateErr.message }); });
                    return;
                }

                db.run('COMMIT;', (commitErr) => {
                    db.close();
                    if (commitErr) {
                        return res.status(500).json({ message: 'Failed to commit transaction', error: commitErr.message });
                    }
                    res.json({ message: 'Wallet updated successfully', wallet: parseFloat(newWallet.toFixed(2)), user_id: targetUserId });
                });
            });
        });
    });
});

// Driver deliveries summary report (per-driver counts, mode breakdown, received amount)
// Optional query: ?date=YYYY-MM-DD (defaults to today)
app.get('/api/reports/driver-deliveries', isAuthenticated, (req, res) => {
    const date = req.query.date || new Date().toISOString().split('T')[0];
    const db = new sqlite3.Database(dbPath);

    const sql = `
        SELECT
            u.id AS driver_id,
            u.full_name AS driver_name,
            COUNT(o.id) AS total_orders,
            SUM(CASE WHEN o.mode = 'COD' THEN 1 ELSE 0 END) AS cod_count,
            SUM(CASE WHEN LOWER(o.source) = 'online' THEN 1 ELSE 0 END) AS online_count,
            SUM(COALESCE(o.received_amount, 0)) AS total_received
        FROM users u
        LEFT JOIN orders o
            ON o.assigned_driver_id = u.id
            AND date(o.order_date) = date(?)
        WHERE u.role = 'driver'
        GROUP BY u.id, u.full_name
        ORDER BY total_orders DESC, u.full_name ASC
    `;

    db.all(sql, [date], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });

        // Normalize numeric types
        const result = rows.map(r => ({
            driver_id: r.driver_id,
            driver_name: r.driver_name,
            total_orders: parseInt(r.total_orders || 0, 10),
            cod_count: parseInt(r.cod_count || 0, 10),
            online_count: parseInt(r.online_count || 0, 10),
            total_received: parseFloat((r.total_received || 0).toString()) // keep numeric
        }));

        res.json({ date, drivers: result });
    });
});

// Get order details for an individual driver
// Optional query: ?date=YYYY-MM-DD (if provided, only orders on that date are returned)
app.get('/api/driver/:id/orders', isAuthenticated, (req, res) => {
    const driverId = parseInt(req.params.id, 10);
    if (isNaN(driverId)) return res.status(400).json({ message: 'Invalid driver id' });

    const dateFilter = req.query.date;
    const db = new sqlite3.Database(dbPath);

    // Fetch orders assigned to this driver, optionally filtered by date
    const orderSql = dateFilter
        ? `SELECT o.*,
                             c.full_name AS customer_name
                 FROM orders o
                 LEFT JOIN users c ON o.customer_id = c.id
                 WHERE o.assigned_driver_id = ? AND date(o.order_date) = date(?)
                 ORDER BY o.order_date DESC`
        : `SELECT o.*,
                             c.full_name AS customer_name
                 FROM orders o
                 LEFT JOIN users c ON o.customer_id = c.id
                 WHERE o.assigned_driver_id = ?
                 ORDER BY o.order_date DESC`;

    const params = dateFilter ? [driverId, dateFilter] : [driverId];

    db.all(orderSql, params, (err, orders) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error fetching orders', error: err.message });
        }

        // For each order, fetch its items
        const itemPromises = orders.map(order => {
            return new Promise((resolve, reject) => {
                const itemsSql = `
                    SELECT
                        oi.product_id,
                        p.product_name,
                        oi.quantity,
                        oi.price_at_sale,
                        oi.purchased_price_at_sale,
                        oi.sub_unit_at_sale
                    FROM order_items oi
                    LEFT JOIN products p ON oi.product_id = p.id
                    WHERE oi.order_id = ?
                `;
                db.all(itemsSql, [order.id], (err, items) => {
                    if (err) return reject(err);
                    // Attach items and normalize some numeric fields
                    order.items = (items || []).map(it => ({
                        product_id: it.product_id,
                        product_name: it.product_name,
                        quantity: it.quantity,
                        price_at_sale: parseFloat(it.price_at_sale || 0),
                        purchased_price_at_sale: parseFloat(it.purchased_price_at_sale || 0),
                        sub_unit_at_sale: it.sub_unit_at_sale
                    }));
                    resolve(order);
                });
            });
        });

        Promise.all(itemPromises)
            .then(populatedOrders => {
                db.close();
                res.json(populatedOrders);
            })
            .catch(pErr => {
                db.close();
                res.status(500).json({ message: 'Database error fetching order items', error: pErr.message });
            });
    });
});

// Distance API route
app.get("/distance", async (req, res) => {
  const { origin, destination } = req.query;

  console.log("Origin:", origin);
  console.log("Destination:", destination);

  if (!origin || !destination) {
    return res.status(400).json({ error: "Please provide both origin and destination coordinates." });
  }

  const apiKey = "AIzaSyB_xOs08tkecnQwTzdKc38mPZ_zhdJfJH8"; // replace with your key
  const url = `https://maps.googleapis.com/maps/api/distancematrix/json?units=metric&origins=${origin}&destinations=${destination}&key=${apiKey}`;

  try {
    const response = await fetch(url);
    const data = await response.json();

    if (data.status !== "OK") {
      console.error("Google API Error:", data);
      return res.status(500).json({ error: "Google API returned an error.", details: data });
    }

    res.json(data);
  } catch (error) {
    console.error("Error fetching distance:", error);
    res.status(500).json({ error: "Failed to fetch distance." });
  }
});
// --- Vendor endpoints with multer upload ---


/// --- VENDOR UPLOADS SETUP & DB TABLE (required by vendor routes) ---

// Ensure vendor upload directory exists
const vendorUploadDir = path.join(__dirname, 'public', 'uploads', 'vendors');
if (!fs.existsSync(vendorUploadDir)) {
    fs.mkdirSync(vendorUploadDir, { recursive: true });
}

// Multer storage for vendor bill images
const vendorStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, vendorUploadDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname);
        cb(null, 'bill-' + uniqueSuffix + ext);
    }
});
const vendorUpload = multer({ storage: vendorStorage });

// Create vendor_details table if not exists
const dbVendorsInit = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Failed to open database for vendor_details setup:', err.message);
    } else {
        const createVendorTableSql = `
            CREATE TABLE IF NOT EXISTS vendor_details (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                phone_number TEXT,
                type TEXT,
                detail TEXT,
                amount REAL DEFAULT 0,
                amount_status TEXT DEFAULT 'Unpaid',
                bill_image_address TEXT,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                payment_date TEXT,
                bill_date TEXT,
                reference TEXT
            )
        `;
        dbVendorsInit.run(createVendorTableSql, (err) => {
            if (err) {
                console.error('Failed to create vendor_details table:', err.message);
            } else {
                console.log('Table "vendor_details" is ready.');
            }
            dbVendorsInit.close();
        });
    }
});

// Optional: Multer error handler for clearer JSON responses on upload errors
app.use((err, req, res, next) => {
    if (err && err.name === 'MulterError') {
        return res.status(400).json({ message: 'File upload error', error: err.message });
    }
    next(err);
});


/**
 * Normalize database row to return a public URL for bill_image_address
 */
function normalizeVendorRow(row) {
    if (!row) return null;
    return {
        ...row,
        bill_image_address: row.bill_image_address ? `/uploads/vendors/${path.basename(row.bill_image_address)}` : null
    };
}

/**
 * GET /api/vendors
 * Optional query: startDate=YYYY-MM-DD & endDate=YYYY-MM-DD
 */
app.get('/api/vendors', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);

    if (!startDate && !endDate) {
        db.all('SELECT * FROM vendor_details ORDER BY id DESC', (err, rows) => {
            db.close();
            if (err) return res.status(500).json({ message: 'Database error', error: err.message });
            return res.json(rows.map(normalizeVendorRow));
        });
        return;
    }

    const start = startDate ? `${startDate} 00:00:00` : '1970-01-01 00:00:00';
    const end = endDate ? `${endDate} 23:59:59` : new Date().toISOString();

    const sql = `SELECT * FROM vendor_details WHERE created_at BETWEEN ? AND ? ORDER BY created_at DESC, id DESC`;
    db.all(sql, [start, end], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows.map(normalizeVendorRow));
    });
});

/**
 * GET /api/vendors/date/:date
 */
app.get('/api/vendors/date/:date', (req, res) => {
    const date = req.params.date;
    if (!date) return res.status(400).json({ message: 'Date is required (YYYY-MM-DD)' });

    const start = `${date} 00:00:00`;
    const end = `${date} 23:59:59`;
    const db = new sqlite3.Database(dbPath);

    db.all('SELECT * FROM vendor_details WHERE created_at BETWEEN ? AND ? ORDER BY id DESC', [start, end], (err, rows) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });
        res.json(rows.map(normalizeVendorRow));
    });
});

/**
 * POST /api/vendors
 * Create vendor. Uses vendorUpload middleware (single file 'bill_image').
 */
app.post('/api/vendors', vendorUpload.single('bill_image'), (req, res) => {
    const { name, phone_number, type, detail, amount, amount_status, created_at, payment_date, bill_date, reference } = req.body;

    if (!name) {
        // remove uploaded file if present
        if (req.file) fs.unlink(vendorFilePath(req.file.filename), () => {});
        return res.status(400).json({ message: 'Vendor name is required' });
    }

    const db = new sqlite3.Database(dbPath);
    const billImageFilename = req.file ? req.file.filename : null;
    const sql = `INSERT INTO vendor_details 
        (name, phone_number, type, detail, amount, amount_status, bill_image_address, created_at, payment_date, bill_date, reference) 
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    const params = [
        name,
        phone_number || null,
        type || 'Regular',
        detail || null,
        amount ? parseFloat(amount) : 0,
        amount_status || 'Unpaid',
        billImageFilename,
        created_at || new Date().toISOString(),
        payment_date || null,
        bill_date || null,
        reference || null
    ];

    db.run(sql, params, function (err) {
        db.close();
        if (err) {
            // cleanup uploaded file on DB error
            if (billImageFilename) fs.unlink(vendorFilePath(billImageFilename), () => {});
            return res.status(500).json({ message: 'Failed to create vendor', error: err.message });
        }
        res.status(201).json({
            message: 'Vendor created successfully',
            id: this.lastID,
            bill_image_address: billImageFilename ? `/uploads/vendors/${billImageFilename}` : null
        });
    });
});

/**
 * PUT /api/vendors/:id
 * Update vendor. Optional file upload 'bill_image' (will replace old file).
 */
app.put('/api/vendors/:id', vendorUpload.single('bill_image'), (req, res) => {
    const { id } = req.params;
    const { name, phone_number, type, detail, amount, amount_status, created_at, payment_date, bill_date, reference } = req.body;

    if (!name) {
        if (req.file) fs.unlink(vendorFilePath(req.file.filename), () => {});
        return res.status(400).json({ message: 'Vendor name is required' });
    }

    const db = new sqlite3.Database(dbPath);

    db.get('SELECT bill_image_address FROM vendor_details WHERE id = ?', [id], (err, current) => {
        if (err) {
            db.close();
            if (req.file) fs.unlink(vendorFilePath(req.file.filename), () => {});
            return res.status(500).json({ message: 'Database error', error: err.message });
        }
        if (!current) {
            db.close();
            if (req.file) fs.unlink(vendorFilePath(req.file.filename), () => {});
            return res.status(404).json({ message: 'Vendor not found' });
        }

        let newFilename = current.bill_image_address;
        if (req.file) {
            newFilename = req.file.filename;
            // delete old file safely
            if (current.bill_image_address) {
                const oldPath = vendorFilePath(current.bill_image_address);
                fs.unlink(oldPath, (e) => { if (e) console.warn('Could not delete old vendor file:', e.message); });
            }
        }

        const sql = `UPDATE vendor_details SET 
            name = ?, phone_number = ?, type = ?, detail = ?, amount = ?, amount_status = ?, 
            bill_image_address = ?, created_at = ?, payment_date = ?, bill_date = ?, reference = ?
            WHERE id = ?`;

        const params = [
            name,
            phone_number || null,
            type || 'Regular',
            detail || null,
            amount ? parseFloat(amount) : 0,
            amount_status || 'Unpaid',
            newFilename,
            created_at || new Date().toISOString(),
            payment_date || null,
            bill_date || null,
            reference || null,
            id
        ];

        db.run(sql, params, function (uErr) {
            db.close();
            if (uErr) {
                // rollback uploaded file if any
                if (req.file) fs.unlink(vendorFilePath(req.file.filename), () => {});
                return res.status(500).json({ message: 'Failed to update vendor', error: uErr.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ message: 'Vendor not found or no changes made' });
            }
            res.json({
                message: 'Vendor updated successfully',
                bill_image_address: newFilename ? `/uploads/vendors/${newFilename}` : null
            });
        });
    });
});

/**
 * PUT /api/vendors/:id/date
 * Update only date fields.
 */
app.put('/api/vendors/:id/date', (req, res) => {
    const { id } = req.params;
    const { created_at, bill_date, payment_date } = req.body || {};

    if (!created_at && !bill_date && !payment_date) {
        return res.status(400).json({ message: 'Provide at least one of: created_at, bill_date, payment_date' });
    }

    const fields = [];
    const params = [];
    if (created_at) { fields.push('created_at = ?'); params.push(created_at); }
    if (bill_date) { fields.push('bill_date = ?'); params.push(bill_date); }
    if (payment_date) { fields.push('payment_date = ?'); params.push(payment_date); }
    params.push(id);

    const sql = `UPDATE vendor_details SET ${fields.join(', ')} WHERE id = ?`;
    const db = new sqlite3.Database(dbPath);
    db.run(sql, params, function (err) {
        db.close();
        if (err) return res.status(500).json({ message: 'Failed to update', error: err.message });
        if (this.changes === 0) return res.status(404).json({ message: 'Vendor not found or no changes made' });
        res.json({ message: 'Vendor dates updated' });
    });
});

/**
 * POST /api/vendors/:id/mark-paid
 */
app.post('/api/vendors/:id/mark-paid', (req, res) => {
    const { id } = req.params;
    const paymentDate = req.body && req.body.payment_date ? req.body.payment_date : new Date().toISOString().split('T')[0];

    const db = new sqlite3.Database(dbPath);
    db.get('SELECT amount_status FROM vendor_details WHERE id = ?', [id], (err, row) => {
        if (err) { db.close(); return res.status(500).json({ message: 'Database error', error: err.message }); }
        if (!row) { db.close(); return res.status(404).json({ message: 'Vendor not found' }); }

        if (row.amount_status === 'Paid') {
            db.close();
            return res.json({ message: 'Already marked Paid' });
        }

        db.run('UPDATE vendor_details SET amount_status = ?, payment_date = ? WHERE id = ?', ['Paid', paymentDate, id], function (uErr) {
            db.close();
            if (uErr) return res.status(500).json({ message: 'Failed to mark paid', error: uErr.message });
            res.json({ message: 'Vendor marked Paid', id, payment_date: paymentDate });
        });
    });
});

/**
 * DELETE /api/vendors/:id
 */
app.delete('/api/vendors/:id', (req, res) => {
    const { id } = req.params;
    const db = new sqlite3.Database(dbPath);

    db.get('SELECT bill_image_address FROM vendor_details WHERE id = ?', [id], (err, vendor) => {
        if (err) {
            db.close();
            return res.status(500).json({ message: 'Database error', error: err.message });
        }

        if (!vendor) {
            db.close();
            return res.status(404).json({ message: 'Vendor not found' });
        }

        db.run('DELETE FROM vendor_details WHERE id = ?', [id], function(deleteErr) {
            db.close();
            if (deleteErr) {
                return res.status(500).json({ message: 'Failed to delete vendor', error: deleteErr.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ message: 'Vendor not found' });
            }

            if (vendor.bill_image_address) {
                const filePath = vendorFilePath(vendor.bill_image_address);
                fs.unlink(filePath, (e) => { if (e) console.warn('Failed to delete vendor file:', e.message); });
            }

            res.json({ message: 'Vendor deleted successfully' });
        });
    });
});

/**
 * GET /api/vendors/report
 */
app.get('/api/vendors/report', (req, res) => {
    const { startDate, endDate } = req.query;
    const db = new sqlite3.Database(dbPath);

    const start = startDate ? `${startDate} 00:00:00` : '1970-01-01 00:00:00';
    const end = endDate ? `${endDate} 23:59:59` : new Date().toISOString();

    const sql = `
        SELECT
            COUNT(id) AS total_count,
            COALESCE(SUM(amount), 0) AS total_amount,
            COALESCE(SUM(CASE WHEN amount_status = 'Paid' THEN amount ELSE 0 END), 0) AS total_paid,
            COALESCE(SUM(CASE WHEN amount_status = 'Unpaid' THEN amount ELSE 0 END), 0) AS total_unpaid
        FROM vendor_details
        WHERE created_at BETWEEN ? AND ?
    `;

    db.get(sql, [start, end], (err, row) => {
        db.close();
        if (err) return res.status(500).json({ message: 'Database error', error: err.message });

        res.json({
            startDate: start,
            endDate: end,
            total_count: row.total_count || 0,
            total_amount: parseFloat(((row.total_amount || 0) + 0).toFixed(2)),
            total_paid: parseFloat(((row.total_paid || 0) + 0).toFixed(2)),
            total_unpaid: parseFloat(((row.total_unpaid || 0) + 0).toFixed(2))
        });
    });
});

/**
 * Multer / upload error middleware (keeps earlier global multer error handler safe)
 * If multer produced an error earlier it will be handled by the existing middleware.
 * This local handler ensures JSON responses during vendor endpoint processing.
 */

// Update wallet for a specific user (admin can update any user, regular users can only update their own)
app.put('/api/users/:id/wallet', isAuthenticated, (req, res) => {
    const targetUserId = parseInt(req.params.id, 10);
    if (isNaN(targetUserId)) return res.status(400).json({ message: 'Invalid user id' });

    const { amount, operation = 'set' } = req.body;
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount < 0) {
        return res.status(400).json({ message: 'A valid non-negative amount is required.' });
    }

    const requesterRole = (req.session.user && req.session.user.role) || 'user';
    const requesterId = req.session.user && req.session.user.id;

    // Regular users may only update their own wallet
    if (requesterRole === 'user' && requesterId !== targetUserId) {
        return res.status(403).json({ message: 'Permission denied. Cannot modify other users\' wallets.' });
    }

    const db = new sqlite3.Database(dbPath);
    db.serialize(() => {
        db.run('BEGIN TRANSACTION;');

        db.get('SELECT wallet FROM users WHERE id = ?', [targetUserId], (err, row) => {
            if (err) {
                db.run('ROLLBACK;', () => { db.close(); res.status(500).json({ message: 'Database error', error: err.message }); });
                return;
            }
            if (!row) {
                db.run('ROLLBACK;', () => { db.close(); res.status(404).json({ message: 'User not found' }); });
                return;
            }

            const currentWallet = typeof row.wallet === 'number' ? row.wallet : parseFloat(row.wallet || 0);
            let newWallet;

            switch (operation) {
                case 'add':
                    newWallet = currentWallet + parsedAmount;
                    break;
                case 'subtract':
                    newWallet = currentWallet - parsedAmount;
                    if (newWallet < 0) {
                        db.run('ROLLBACK;', () => { db.close(); res.status(400).json({ message: 'Insufficient wallet balance.' }); });
                        return;
                    }
                    break;
                case 'set':
                    newWallet = parsedAmount;
                    break;
                default:
                    db.run('ROLLBACK;', () => { db.close(); res.status(400).json({ message: 'Invalid operation. Use "add", "subtract", or "set".' }); });
                    return;
            }

            db.run('UPDATE users SET wallet = ? WHERE id = ?', [newWallet, targetUserId], function (updateErr) {
                if (updateErr) {
                    db.run('ROLLBACK;', () => { db.close(); res.status(500).json({ message: 'Failed to update wallet', error: updateErr.message }); });
                    return;
                }

                db.run('COMMIT;', (commitErr) => {
                    db.close();
                    if (commitErr) {
                        return res.status(500).json({ message: 'Failed to commit transaction', error: commitErr.message });
                    }
                    res.json({
                        message: 'Wallet updated successfully',
                        user_id: targetUserId,
                        wallet: parseFloat(newWallet.toFixed(2))
                    });
                });
            });
        });
    });
});






// Start server
app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});