import express from "express";
import cookieParser from "cookie-parser";
import path from "path";
import { fileURLToPath } from "url";
import axios from "axios";
import rateLimit from "express-rate-limit";
import fs from "fs/promises";
import puppeteer from "puppeteer";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const USERS_FILE = path.join(__dirname, "users.json");

const app = express();
const port = 3000;

// Rate limiting: 100 requests per 15 minutes
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(limiter);
app.use(cookieParser());
app.use(express.json());

const HISTORY = []; // In-memory attendance history

// Helper: User Management
async function getUsers() {
  try {
    const data = await fs.readFile(USERS_FILE, "utf-8");
    return JSON.parse(data);
  } catch (e) {
    return [];
  }
}

async function saveUser(user) {
  const users = await getUsers();
  const idx = users.findIndex(u => u.username === user.username);
  if (idx >= 0) {
    users[idx] = { ...users[idx], ...user };
  } else {
    users.push(user);
  }
  await fs.writeFile(USERS_FILE, JSON.stringify(users, null, 2));
}

// Middleware: Check for Login Session
const requireAuth = (req, res, next) => {
  if (req.cookies.session_user) {
    next();
  } else {
    res.redirect("/login");
  }
};

app.get("/login", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

// Best guess for MyCamu Login API
const MYCAMU_LOGIN_URL = "https://student.bennetterp.camu.in/api/login/authenticate"; 

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: "Username and Password required" });
  }

  console.log(`[Login] Attempting login for ${username} via Puppeteer...`);

  let browser = null;
  try {
    browser = await puppeteer.launch({
      headless: "new",
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    
    // Token Capture Variables
    let capturedToken = null;

    // 1. Monitor Responses (Login API response)
    page.on('response', async response => {
        try {
            const url = response.url();
            // Look for login/authenticate responses
            if (url.includes('login') || url.includes('authenticate') || url.includes('token')) {
                const contentType = response.headers()['content-type'];
                if (contentType && contentType.includes('application/json')) {
                    const json = await response.json();
                    if (json.token) capturedToken = json.token;
                    else if (json.data && json.data.token) capturedToken = json.data.token;
                    else if (json.auth_token) capturedToken = json.auth_token;
                    
                    if (capturedToken) console.log(`[Login] Captured token from API response: ${url}`);
                }
            }
        } catch (e) { /* ignore */ }
    });

    // 2. Monitor Requests (Subsequent API calls using the token)
    await page.setRequestInterception(true);
    page.on('request', request => {
        const headers = request.headers();
        const url = request.url();
        
        // Log headers for API calls to help debug
        if (url.includes('api') || url.includes('student')) {
             fs.appendFile('login_headers.log', `[${request.method()}] ${url}\n${JSON.stringify(headers, null, 2)}\n\n`, () => {});
        }

        const auth = headers['authorization'] || headers['Authorization'] || headers['x-auth-token'] || headers['token'] || headers['x-camu-auth'];
        
        if (auth && !capturedToken) {
             if (auth.startsWith('Bearer ')) {
                 capturedToken = auth.split(' ')[1];
             } else {
                 capturedToken = auth;
             }
             if (capturedToken) console.log(`[Login] Captured token from outgoing request header: ${url}`);
        }
        request.continue();
    });

    // Go to MyCamu
    await page.goto("https://student.bennetterp.camu.in/", { waitUntil: 'networkidle2', timeout: 60000 });

    // Check if we are on the login page
            console.log("[Login] Page loaded. searching for inputs...");
            
            // Wait for any input to appear
            try {
                await page.waitForSelector('input', { visible: true, timeout: 15000 });
            } catch (e) {
                console.log("[Login] Timeout waiting for any input. Dumping page content...");
                const html = await page.content();
                await fs.writeFile("login_page_dump.html", html);
                throw new Error("Login page did not load correctly (no inputs found). See login_page_dump.html");
            }

            // Find username and password fields dynamically
            const inputFields = await page.$$eval('input', inputs => inputs.map(i => ({
                id: i.id,
                name: i.name,
                type: i.type,
                placeholder: i.placeholder,
                visible: i.offsetParent !== null
            })));

            console.log("[Login] Found inputs:", JSON.stringify(inputFields, null, 2));
            await fs.writeFile("login_debug.log", JSON.stringify(inputFields, null, 2));
            
            // Dump the form HTML to find the submit button
            const formHtml = await page.evaluate(() => {
                const forms = document.querySelectorAll('form');
                if (forms.length > 0) return forms[0].outerHTML;
                return document.body.innerHTML; // Fallback
            });
            await fs.writeFile("login_form_dump.html", formHtml);

            // Heuristic to find username and password fields
            let usernameSelector = '#username';
            let passwordSelector = '#password';

            const userField = inputFields.find(i => i.visible && (i.type === 'text' || i.type === 'email' || i.name?.includes('user') || i.id?.includes('user') || i.name === 'Email'));
            const passField = inputFields.find(i => i.visible && (i.type === 'password' || i.name === 'pwd'));

            if (userField) {
                usernameSelector = userField.id ? `#${userField.id}` : `input[name="${userField.name}"]`;
                console.log(`[Login] Detected username field: ${usernameSelector}`);
            }
            if (passField) {
                passwordSelector = passField.id ? `#${passField.id}` : `input[name="${passField.name}"]`;
                console.log(`[Login] Detected password field: ${passwordSelector}`);
            }

            // Type credentials
            await page.type(usernameSelector, username);
            await page.type(passwordSelector, password);
            
            // Try to find and click the submit button
            console.log("[Login] Looking for submit button...");
            try {
                // Try common submit button selectors
                const submitSelector = 'button[type="submit"], input[type="submit"], button:not([type="button"])';
                const button = await page.$(submitSelector);
                if (button) {
                     console.log("[Login] Found submit button, clicking...");
                     await button.click();
                } else {
                     console.log("[Login] No explicit submit button found, trying class selector...");
                     const classButton = await page.$('.login-btn');
                     if (classButton) {
                        console.log("[Login] Found .login-btn, clicking...");
                        await classButton.click();
                     } else {
                        console.log("[Login] No submit button found, trying form submit...");
                         // Try to submit the form directly via JS
                        const submitted = await page.evaluate(() => {
                            const form = document.querySelector('form');
                            if (form) {
                                form.submit();
                                return true;
                            }
                            return false;
                        });
                        
                        if (!submitted) {
                            console.log("[Login] No form found, pressing Enter...");
                            await page.keyboard.press('Enter');
                        }
                     }
                }
            } catch (e) {
                console.log(`[Login] Error clicking submit: ${e.message}, falling back to Enter`);
                await page.keyboard.press('Enter');
            }

            // Wait for navigation to dashboard or error
    // Success indicator: URL change or 'Timetable' element (from mycamubot.py)
    try {
        await page.waitForFunction(
            () => {
                // Check for error
                if (document.body.innerText.includes("Invalid username or password")) return true;
                if (document.body.innerText.includes("User not found")) return true;
                // Check for success (Dashboard elements)
                if (window.location.href.includes("home") || window.location.href.includes("dashboard") || window.location.href.includes("/v2/")) return true;
                if (document.querySelector('#Timetable')) return true; // From mycamubot.py
                if (document.querySelector('#camu_chat_widget_container')) return true; // Chat widget usually means app loaded
                return false;
            },
            { timeout: 30000 }
        );
    } catch (e) {
        console.log("[Login] Timeout waiting for response, checking current state...");
    }

    const content = await page.content();
    const currentUrl = page.url();

    // Check for specific error messages
    if (content.includes("Invalid username or password") || content.includes("User not found")) {
        console.log(`[Login] Invalid credentials for ${username}`);
        return res.status(401).json({ ok: false, error: "Invalid credentials" });
    }

    // Check for success indicators
    const isSuccess = currentUrl.includes("home") || 
                      currentUrl.includes("dashboard") || 
                      currentUrl.includes("/v2/") ||
                      content.includes("Timetable");

    if (isSuccess) {
                 // Wait a bit for the SPA to settle and make API calls
                 console.log("[Login] URL indicates success. Waiting 5 seconds for background API calls...");
                 await new Promise(r => setTimeout(r, 5000));

                 console.log(`[Login] Success for ${username}`);
                 
                 // Priority 1: Use captured token from network (Most reliable)
                 let token = capturedToken;
                 if (token) {
                     console.log("[Login] Using token captured from network traffic.");
                 }

                 // Priority 2: Extract Token from Cookies
                 const cookies = await page.cookies();
                 if (!token) {
                     console.log("[Login] Cookies found:", cookies.map(c => c.name).join(", "));
                     await fs.writeFile("login_cookies.log", JSON.stringify(cookies, null, 2));

                     token = cookies.find(c => c.name === 'token')?.value || cookies.find(c => c.name === 'auth_token')?.value || cookies.find(c => c.name === 'PHPSESSID')?.value;
                 }

                 // Priority 3: Check LocalStorage and SessionStorage
                 if (!token) {
                     console.log("[Login] Token not found in cookies, checking LocalStorage/SessionStorage...");
                     const storageData = await page.evaluate(() => {
                         const local = { ...localStorage };
                         const session = { ...sessionStorage };
                         return { local, session };
                     });
                     
                     console.log("[Login] Storage Data:", JSON.stringify(storageData, null, 2));
                     await fs.writeFile("login_storage.log", JSON.stringify(storageData, null, 2));

                     // Common keys for JWT/Auth tokens
                     const possibleKeys = ['token', 'auth_token', 'access_token', 'user_token', 'id_token', 'camu_token'];
                     
                     // Search in LocalStorage
                     for (const key of Object.keys(storageData.local)) {
                         if (possibleKeys.some(pk => key.toLowerCase().includes(pk)) || (storageData.local[key] && storageData.local[key].length > 20)) {
                             // Simple heuristic: look for long strings that might be tokens
                             if (key.toLowerCase().includes('token')) {
                                token = storageData.local[key];
                                console.log(`[Login] Found token in LocalStorage key: ${key}`);
                                break;
                             }
                         }
                     }

                     // Search in SessionStorage if still not found
                     if (!token) {
                         for (const key of Object.keys(storageData.session)) {
                             if (key.toLowerCase().includes('token')) {
                                token = storageData.session[key];
                                console.log(`[Login] Found token in SessionStorage key: ${key}`);
                                break;
                             }
                         }
                     }
                 }

                 // Strict Check: If no token found, it's NOT a valid login
                 if (!token) {
                     console.warn(`[Login] FAILED: ${username} - Page loaded but no token found! URL: ${page.url()}`);
                     await fs.writeFile("login_failed_no_token.html", await page.content());
                     return res.status(401).json({ 
                        ok: false, 
                        error: "Login failed: Authentication token not found. Please ensure you are using valid Bennett MyCamu credentials." 
                     });
                 }

                 // Save to users.json
                 await saveUser({ 
                     username, 
                     password, 
                     token, 
                     lastLogin: Date.now() 
                 });
                 
                 // Set persistent cookie for our app
                 res.cookie("session_user", username, { 
                    httpOnly: true, 
                    maxAge: 365 * 24 * 60 * 60 * 1000 
                 });
                 
                 return res.json({ ok: true, token });
            } else {
                console.log(`[Login] Unknown state for ${username}. URL: ${currentUrl}`);
                // Dump content for debug
                const html = await page.content();
                await fs.writeFile("login_unknown_state.html", html);
                await fs.writeFile("login_url.log", `URL: ${currentUrl}\nTitle: ${await page.title()}`);
                return res.status(401).json({ ok: false, error: "Login failed or MyCamu is slow. Please try again." });
            }

  } catch (error) {
    console.error(`[Login] Error: ${error.message}`);
    await fs.writeFile("login_error.log", `[${new Date().toISOString()}] ${error.message}\n${error.stack}\n`);
    return res.status(500).json({ ok: false, error: "Internal Server Error during Login" });
  } finally {
    if (browser) await browser.close();
  }
});

app.get("/api/history", requireAuth, (req, res) => {
  res.json({ history: HISTORY });
});

app.get("/scanner", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "scanner.html"));
});

app.get("/logout", (req, res) => {
  res.clearCookie("session_user");
  res.redirect("/login");
});

// Protected Home Page
app.get("/", (req, res, next) => {
  // First check clearance (Cloudflare-like)
  const cleared = req.cookies && req.cookies.clearance === "1";
  if (!cleared) return res.redirect("/scanner");
  
  // Then check Auth (MyCamu-like)
  if (!req.cookies.session_user) return res.redirect("/login");
  
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.post("/api/verify", (req, res) => {
  // Simple auto-clearance without CAPTCHA
  res.cookie("clearance", "1", {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 15 * 60 * 1000
  });
  return res.json({ ok: true });
});

// Configuration for Bennett University MyCamu
// Mapped from 'key156' in combined.min.js
const MYCAMU_API_URL = "https://student.bennetterp.camu.in/api/Attendance/record-online-attendance"; 
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// REAL Student Group Configuration
// Use the shared 'authToken' from the client for the main user, 
// and keep specific tokens for friends if needed.
const STUDENT_GROUP = [
  { 
    id: "E22CSEU0001", 
    name: "Me (Main User)", 
    token: "DYNAMIC" // Will use req.body.authToken
  },
  /*
  { 
    id: "E22CSEU0002", 
    name: "Friend A", 
    token: "REPLACE_WITH_REAL_AUTH_TOKEN_OR_COOKIE_2" 
  }
  */
];

app.post("/api/mark-attendance", async (req, res) => {
  let { qr_code, lat, long, deviceId, authToken } = req.body;

  // Auto-fill authToken from session if missing
  let currentSessionUser = null;
  if (!authToken && req.cookies.session_user) {
      const users = await getUsers();
      currentSessionUser = users.find(u => u.username === req.cookies.session_user);
      if (currentSessionUser && currentSessionUser.token) {
          authToken = currentSessionUser.token;
          console.log(`[Backend] Auto-filled authToken for ${req.cookies.session_user}`);
      }
  }

  if (!qr_code) {
    return res.status(400).json({ ok: false, error: "No QR code provided" });
  }

  // Build the dynamic group from users.json + the current request token
  const dynamicGroup = [];
  
  // 1. Add current user (priority)
  if (authToken) {
      dynamicGroup.push({
          id: "current",
          name: "Me (Current Session)",
          token: authToken
      });
  }

  // 2. Add other valid users from local storage
  try {
      const allUsers = await getUsers();
      allUsers.forEach(u => {
          // Avoid duplicates if the token matches the current session
          if (u.token && u.token !== authToken) {
              dynamicGroup.push({
                  id: u.username,
                  name: u.username.split('@')[0], // Display name from email
                  token: u.token
              });
          }
      });
  } catch (err) {
      console.warn("Failed to load users for group attendance:", err);
  }

  console.log(`[Backend] Received QR Code: ${qr_code}`);
  console.log(`[Backend] Client Config: Lat=${lat}, Long=${long}, DeviceID=${deviceId || 'Default'}`);
  
  if (dynamicGroup.length === 0) {
      console.warn(`[Backend] No Auth Token provided! Attendance calls will likely fail.`);
  }

  console.log(`[Backend] Processing attendance for ${dynamicGroup.length} students...`);

  const results = [];
  
  // Parallel execution for real-time speed
  const promises = dynamicGroup.map(async (student) => {
    let studentToken = student.token;
    
    // Skip if token is missing
    if (!studentToken || studentToken.startsWith("REPLACE_WITH")) {
      console.warn(`[Skipping] ${student.name} - Token not configured`);
      return { student: student.name, status: "Skipped (No Token)" };
    }

    try {
      console.log(`[MyCamu] Sending request for ${student.name}...`);

      // Determine headers based on auth type
      let headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      };

      if (student.token && student.token !== "SESSION_COOKIE_AUTH") {
        headers['Authorization'] = `Bearer ${student.token}`;
      }
      
      if (student.cookies) {
        headers['Cookie'] = student.cookies;
      } else if (student.token) {
        headers['Cookie'] = `token=${student.token}`;
      }

      let attendanceId = qr_code;
      // If QR is a URL, try to extract the ID
      if (qr_code.startsWith("http")) {
          try {
              const url = new URL(qr_code);
              const pathParts = url.pathname.split('/');
              const possibleId = pathParts[pathParts.length - 1];
              if (possibleId && possibleId.length > 5) {
                  attendanceId = possibleId;
              }
          } catch (e) { /* ignore */ }
      }

      const response = await axios.post(MYCAMU_API_URL, {
        // Payload matching the structure from verify_endpoints.js
        "attendanceId": attendanceId, // Derived from QR code
        "qrCode": qr_code,            // The full QR string
        "latitude": lat || "28.4595",
        "longitude": long || "77.5134", 
        "accuracy": "20.5"
      }, {
        headers: headers,
        timeout: 5000,
        validateStatus: () => true
      });
      
      console.log(`[MyCamu] Response for ${student.name}: ${response.status}`);
      
      let statusMsg = `Recorded (Status: ${response.status})`;
      if (response.status === 200) {
          statusMsg = "Success";
      } else {
          statusMsg = `Failed (${response.status})`;
          if (response.data) console.log("Error Data:", JSON.stringify(response.data).substring(0, 200));
      }

      // Log to History
      const record = {
        student: student.name,
        timestamp: new Date().toISOString(),
        qr: qr_code,
        status: statusMsg
      };
      HISTORY.push(record);
      
      return { student: student.name, status: statusMsg };

    } catch (error) {
      console.error(`[Error] ${student.name}: ${error.message}`);
      return { student: student.name, status: `Error: ${error.message}` };
    }
  });

  const finalResults = await Promise.all(promises);
  return res.json({ ok: true, results: finalResults });
});

app.use((req, res, next) => {
  const allowed =
    req.path === "/scanner" ||
    req.path.startsWith("/api") ||
    req.path === "/favicon.ico";
  const cleared = req.cookies && req.cookies.clearance === "1";
  if (allowed || cleared) {
    next();
  } else {
    res.redirect("/scanner");
  }
});

app.use(express.static(path.join(__dirname, "public")));

app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}/`);
});
