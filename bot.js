const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

let client = null;
let qrCodeImage = null;
let isReady = false;
let sessionTimeoutId = null; // Timer ID for hang detection (the trigger)
let countdownIntervalId = null; // NEW: Timer ID for the visual countdown display

// --- Global Error Handling for stability ---
process.on('unhandledRejection', (reason, promise) => {
    // Catches promises that reject but don't have a .catch()
    console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
    // Catches synchronous errors that were not caught
    console.error('❌ Uncaught Exception:', err.message);
});
// -------------------------------------------

// NEW: Function to stop the countdown display
function stopCountdown() {
    if (countdownIntervalId) {
        clearInterval(countdownIntervalId);
        countdownIntervalId = null;
    }
}

// NEW: Function to start the visual countdown display
function startCountdown() {
    let timeLeft = 120; // Matches the session timeout
    stopCountdown(); // Ensure any old interval is cleared
    
    console.log(`\n⏱️ Hang Detection active. Session will reset in ${timeLeft}s if not ready.`);

    countdownIntervalId = setInterval(() => {
        timeLeft--;
        if (timeLeft >= 0) {
            // Logs the remaining time every second
            console.log(`⏰ Remaining time before forced restart: ${timeLeft}s`);
        } else {
            // Safety measure, the sessionTimeoutId handles the actual trigger
            stopCountdown();
        }
    }, 1000); // 1 second interval
}

async function initWhatsApp() {
  // Use Puppeteer's Chromium executable path
  const executablePath = puppeteer.executablePath(); 

  // Configuration optimized for stability in constrained environments
  const clientOptions = {
    authStrategy: new LocalAuth(),
    puppeteer: {
      executablePath,
      headless: true,
      // EXTREMELY OPTIMIZED: Focused on resource and throttling prevention
      args: [
        '--no-sandbox', 
        '--disable-setuid-sandbox', 
        '--disable-dev-shm-usage', // Critical for limited memory environments
        // Focus on preventing background throttling and ensuring process stability:
        '--disable-web-security',
        '--disable-background-timer-throttling', // Prevents browser throttling when in background
        '--disable-backgrounding-occluded-windows', // Keeps the process active
        '--disable-features=site-per-process', // Simplifies security model for speed
        '--no-first-run', 
        '--no-default-browser-check', 
      ]
    },
    qrMaxRetries: 3,
  };
  
  client = new Client(clientOptions);

  client.on('qr', async (qr) => {
    if (sessionTimeoutId) clearTimeout(sessionTimeoutId); // Clear any old trigger timeout
    stopCountdown(); // Stop any active countdown
    qrCodeImage = await qrcode.toDataURL(qr);
    isReady = false;
    console.log('📲 QR Code Generated. Please scan with your mobile device.');
  });
  
  // New event for better feedback during connection
  client.on('loading_screen', (percent, message) => {
      console.log(`⏳ Loading WhatsApp Web: ${percent}% - ${message}`);
  });

  client.on('ready', () => {
    if (sessionTimeoutId) clearTimeout(sessionTimeoutId); // Clear timeout on success
    stopCountdown(); // Stop countdown on success
    isReady = true;
    qrCodeImage = null;
    console.log('✅ WhatsApp is ready. Bot is connected and operational.');
    // Confirming session file location (only descriptive, can't be changed)
    console.log('💾 Session saved locally in the ".wwebjs_auth" folder.');
  });

  // Listener for when the browser/client state changes
  client.on('change_state', state => {
      console.log('⚙️ Client State Changed:', state);
  });
  
  // --- MESSAGE LISTENER (CRITICAL FIX) ---
  client.on('message', async message => {
    try {
      // This will now show message activity in your terminal, confirming the connection is working.
      console.log(`✉️ Message Received from ${message.from}. Content: ${message.body.substring(0, 50)}...`);

      // Simple functionality test: If the user sends '!ping', the bot replies 'Pong!'
      if (message.body.toLowerCase() === '!ping') {
        // message.reply() is the safest way to send a response to the current chat
        await message.reply('Pong! The bot is active and responding.');
        console.log('↩️ Replied to !ping command.');
      }
      
      const chat = await message.getChat();
      // Example of getting chat information
      // console.log(`Chat Name: ${chat.name}`);

    } catch (error) {
      // Log any errors that occur while processing an incoming message
      console.error('❌ Error processing incoming message:', error.message);
    }
  });
  // --- END OF MESSAGE LISTENER ---

  client.on('disconnected', async (reason) => {
    if (sessionTimeoutId) clearTimeout(sessionTimeoutId); // Clear trigger timeout
    stopCountdown(); // Clear visual countdown
    console.log('❌ Disconnected:', reason);
    await restartClient();
  });

  client.on('auth_failure', async (msg) => {
    if (sessionTimeoutId) clearTimeout(sessionTimeoutId); // Clear trigger timeout
    stopCountdown(); // Clear visual countdown
    console.log('⚠️ Auth Failure:', msg);
    // Force a full session cleanup and restart on failure
    await logoutSession();
  });

  // Attempt initialization with logging and hang detection
  try {
      console.log('🚀 Initializing WhatsApp client...');
      await client.initialize();
      
      // Start the visual countdown immediately after initialization
      startCountdown();

      // HANG DETECTION TIMEOUT (120 seconds) - The actual trigger
      sessionTimeoutId = setTimeout(() => {
          if (!isReady) {
              // stopCountdown is called inside logoutSession, but stopping it here too for clean logging.
              stopCountdown(); 
              console.error('⚠️ TIMEOUT (120s): Client failed to reach "ready" state. Forcing session cleanup to resolve hang.');
              // Force cleanup if the ready state was never reached
              logoutSession(); 
          }
      }, 120000); // 120 seconds (120000ms)

  } catch (e) {
      if (sessionTimeoutId) clearTimeout(sessionTimeoutId);
      stopCountdown(); // Stop countdown on failure
      console.error('🔥 CRITICAL: Client initialization failed:', e.message);
  }
}

async function restartClient() {
  if (sessionTimeoutId) clearTimeout(sessionTimeoutId); // Clear trigger timeout
  stopCountdown(); // Clear visual countdown
  console.log('attempting restart');
  try {
    // Attempt graceful destruction first
    if (client) await client.destroy().catch(e => console.log('Destroy soft fail:', e.message));
  } catch (err) {
    console.log('⚠️ Error while destroying client:', err.message);
  }

  isReady = false;
  qrCodeImage = null;
  console.log('🔁 Restarting WhatsApp client...');
  initWhatsApp();
}

async function logoutSession() {
  if (sessionTimeoutId) clearTimeout(sessionTimeoutId); // Clear trigger timeout
  stopCountdown(); // Clear visual countdown
  try {
    if (client) {
      console.log('Logging out client...');
      // Soft fail logout and destroy to prevent hanging
      await client.logout().catch(e => console.log('Logout soft fail:', e.message));
      await client.destroy().catch(e => console.log('Destroy soft fail:', e.message));
    }

    const sessionPath = path.join(__dirname, '.wwebjs_auth');
    if (fs.existsSync(sessionPath)) {
      // Attempt to delete the session folder to ensure a clean start
      fs.rmSync(sessionPath, { recursive: true, force: true });
      console.log('🗑️ .wwebjs_auth session folder deleted');
    }
  } catch (err) {
    console.error('❌ Error during logout/cleanup:', err.message);
  }

  isReady = false;
  qrCodeImage = null;
  console.log('🔄 Starting fresh initialization...');
  initWhatsApp();
}

module.exports = {
  initWhatsApp,
  getClient: () => client,
  getStatus: () => isReady,
  getQr: () => qrCodeImage,
  logoutSession
};
