#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, Tool } from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, BrowserContext, Page } from "playwright";

const EMAIL = process.env.BETTERHELP_EMAIL ?? "";
const PASSWORD = process.env.BETTERHELP_PASSWORD ?? "";
const HEADLESS = process.env.BETTERHELP_HEADLESS !== "false";
const BASE_URL = "https://www.betterhelp.com";

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;
let loggedIn = false;

async function getPage(): Promise<Page> {
  if (!browser) {
    browser = await chromium.launch({ headless: HEADLESS });
    context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 900 },
    });
    page = await context.newPage();
  }
  return page!;
}

async function ensureLoggedIn(p: Page): Promise<void> {
  if (loggedIn) return;
  if (!EMAIL || !PASSWORD) throw new Error("BETTERHELP_EMAIL and BETTERHELP_PASSWORD required");
  
  await p.goto(`${BASE_URL}/login`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  await p.fill('input[type="email"], input[name="email"], #email', EMAIL);
  await p.fill('input[type="password"], input[name="password"], #password', PASSWORD);
  await p.click('button[type="submit"], button:has-text("Log In"), button:has-text("Sign In")');
  
  try { await p.waitForNavigation({ timeout: 15000 }); } catch {}
  await p.waitForTimeout(3000);
  loggedIn = true;
}

async function getTherapistInfo(): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/therapist`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  const therapist = await p.evaluate(() => ({
    name: document.querySelector('[class*="therapist-name"], h1, h2')?.textContent?.trim(),
    credentials: document.querySelector('[class*="credentials"]')?.textContent?.trim(),
    specialties: Array.from(document.querySelectorAll('[class*="specialty"] li, [class*="expertise"] li')).map(s => s.textContent?.trim()),
    bio: document.querySelector('[class*="bio"], [class*="about"]')?.textContent?.trim(),
    photo: (document.querySelector('[class*="therapist-photo"] img, [class*="avatar"] img') as HTMLImageElement)?.src,
    experience: document.querySelector('[class*="experience"]')?.textContent?.trim(),
    approach: document.querySelector('[class*="approach"]')?.textContent?.trim(),
  }));
  
  return { therapist, url: p.url() };
}

async function listSessions(): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/sessions`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  const sessions = await p.evaluate(() => {
    const results: Array<{ id: string; date: string; time: string; duration: string; type: string; status: string }> = [];
    const cards = document.querySelectorAll('[class*="session-card"], [class*="appointment-card"]');
    cards.forEach((card, i) => {
      results.push({
        id: `session-${i}`,
        date: card.querySelector('[class*="date"]')?.textContent?.trim() ?? '',
        time: card.querySelector('[class*="time"]')?.textContent?.trim() ?? '',
        duration: card.querySelector('[class*="duration"]')?.textContent?.trim() ?? '45 min',
        type: card.querySelector('[class*="type"]')?.textContent?.trim() ?? 'Video',
        status: card.querySelector('[class*="status"]')?.textContent?.trim() ?? 'Scheduled',
      });
    });
    return results;
  });
  
  return { sessions, count: sessions.length, url: p.url() };
}

async function bookSession(args: { date?: string; time?: string; type?: string; confirm?: boolean }): Promise<object> {
  // A specific requested slot is required so we never silently book a wrong time.
  if (!args.date || !args.time) {
    return {
      status: "error",
      message: "date and time are required to book a session. Refusing to book an arbitrary slot.",
    };
  }

  const p = await getPage();
  await ensureLoggedIn(p);

  await p.goto(`${BASE_URL}/schedule`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);

  // Select session type if specified
  if (args.type) {
    try { await p.click(`button:has-text("${args.type}"), [class*="session-type"]:has-text("${args.type}")`); await p.waitForTimeout(1000); } catch {}
  }

  // Find the slot that matches the REQUESTED date+time. We must NOT fall back to
  // slots[0] / any other slot \u2014 booking a different time than requested is worse
  // than failing. Read each available slot's label and match on date and time.
  const req = `${args.date} ${args.time}`.toLowerCase();
  const reqTime = args.time.toLowerCase().replace(/\s+/g, "");
  const reqDate = args.date.toLowerCase();
  const slotHandles = await p.$$('[class*="time-slot"], [class*="available-slot"]');
  let matched: (typeof slotHandles)[number] | undefined;
  const availableLabels: string[] = [];
  for (const h of slotHandles) {
    let label = "";
    try { label = ((await h.textContent()) ?? "").trim(); } catch {}
    if (label) availableLabels.push(label);
    const norm = label.toLowerCase();
    const normTight = norm.replace(/\s+/g, "");
    if (
      norm.includes(req) ||
      (norm.includes(reqDate) && normTight.includes(reqTime))
    ) {
      matched = h;
      break;
    }
  }

  if (!matched) {
    // Fail loud rather than booking a different slot.
    return {
      status: "slot_unavailable",
      requested: { date: args.date, time: args.time, type: args.type },
      available_slots: availableLabels,
      message:
        `The requested slot (${args.date} ${args.time}) was not found among the available slots. ` +
        `No session was booked. Pick one of available_slots and try again.`,
      url: p.url(),
    };
  }

  // SAFETY GATE: do not actually book unless explicitly confirmed.
  if (args.confirm !== true) {
    return {
      status: "preview",
      requested: { date: args.date, time: args.time, type: args.type ?? "Live Session" },
      message:
        `PREVIEW only: a matching slot for ${args.date} ${args.time} was found but NOT booked. ` +
        `Call book_session again with confirm:true to actually book this session.`,
      url: p.url(),
    };
  }

  try {
    await matched.click();
    await p.waitForTimeout(1000);
  } catch {
    return {
      status: "error",
      requested: { date: args.date, time: args.time },
      message: "Found the requested slot but could not select it. No session was booked.",
      url: p.url(),
    };
  }

  try {
    await p.click('button:has-text("Confirm"), button:has-text("Book"), button:has-text("Schedule")');
    await p.waitForTimeout(2000);
  } catch {
    return { status: "manual_required", message: "Could not click confirm. The session was NOT booked.", url: p.url() };
  }

  // VERIFY-OR-FAIL-LOUD: confirm the booking actually went through by reading a
  // real on-page confirmation. Do not claim "booked" just because we clicked.
  const confirmation = await p.evaluate(() => {
    const el = document.querySelector(
      '[class*="confirmation"], [class*="booked"], [class*="success"], [class*="scheduled"]'
    );
    return el?.textContent?.trim() ?? "";
  });

  if (!confirmation) {
    return {
      status: "unknown",
      requested: { date: args.date, time: args.time, type: args.type ?? "Live Session" },
      message:
        "Confirm was clicked but NO booking confirmation could be read from the page. " +
        "Booking status is UNKNOWN. Check your BetterHelp sessions before retrying to avoid a duplicate booking.",
      url: p.url(),
    };
  }

  return {
    status: "booked",
    date: args.date,
    time: args.time,
    type: args.type ?? "Live Session",
    confirmation,
    url: p.url(),
  };
}

async function cancelSession(args: { session_id: string }): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/sessions`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  try {
    await p.click('button:has-text("Cancel Session"), [class*="cancel-btn"]');
    await p.waitForTimeout(1000);
    await p.click('button:has-text("Yes"), button:has-text("Confirm")');
    await p.waitForTimeout(2000);
    return { session_id: args.session_id, status: "cancelled", url: p.url() };
  } catch {
    return { session_id: args.session_id, status: "manual_required", url: p.url() };
  }
}

async function sendMessage(args: { message: string }): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/messages`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  try {
    await p.fill('textarea[name*="message"], textarea[placeholder*="message"], .message-input', args.message);
    await p.click('button:has-text("Send"), button[type="submit"]');
    await p.waitForTimeout(2000);
    return { status: "sent", message_preview: args.message.substring(0, 50), url: p.url() };
  } catch {
    return { status: "manual_required", url: p.url() };
  }
}

async function getMessages(args: { limit?: number }): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/messages`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  const messages = await p.evaluate((limit) => {
    const results: Array<{ id: string; sender: string; content: string; timestamp: string }> = [];
    const items = document.querySelectorAll('[class*="message-item"], [class*="message-row"]');
    items.forEach((item, i) => {
      if (i >= (limit ?? 20)) return;
      results.push({
        id: `msg-${i}`,
        sender: item.querySelector('[class*="sender"], [class*="author"]')?.textContent?.trim() ?? '',
        content: item.querySelector('[class*="content"], [class*="body"], p')?.textContent?.trim() ?? '',
        timestamp: item.querySelector('[class*="time"], [class*="date"]')?.textContent?.trim() ?? '',
      });
    });
    return results;
  }, args.limit ?? 20);
  
  return { messages, count: messages.length, url: p.url() };
}

async function getWorksheets(): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/worksheets`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  const worksheets = await p.evaluate(() => {
    const results: Array<{ id: string; title: string; description: string; status: string }> = [];
    const cards = document.querySelectorAll('[class*="worksheet-card"], [class*="activity-card"]');
    cards.forEach((card, i) => {
      results.push({
        id: `ws-${i}`,
        title: card.querySelector('[class*="title"], h3, h4')?.textContent?.trim() ?? '',
        description: card.querySelector('[class*="description"], p')?.textContent?.trim() ?? '',
        status: card.querySelector('[class*="status"]')?.textContent?.trim() ?? 'Not Started',
      });
    });
    return results;
  });
  
  return { worksheets, count: worksheets.length, url: p.url() };
}

async function getJournals(): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/journal`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  const entries = await p.evaluate(() => {
    const results: Array<{ id: string; date: string; preview: string; mood: string }> = [];
    const items = document.querySelectorAll('[class*="journal-entry"], [class*="entry-card"]');
    items.forEach((item, i) => {
      results.push({
        id: `entry-${i}`,
        date: item.querySelector('[class*="date"]')?.textContent?.trim() ?? '',
        preview: item.querySelector('[class*="content"], p')?.textContent?.trim()?.substring(0, 100) ?? '',
        mood: item.querySelector('[class*="mood"]')?.textContent?.trim() ?? '',
      });
    });
    return results.slice(0, 20);
  });
  
  return { entries, count: entries.length, url: p.url() };
}

async function getAccountStatus(): Promise<object> {
  const p = await getPage();
  await ensureLoggedIn(p);
  
  await p.goto(`${BASE_URL}/account`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await p.waitForTimeout(2000);
  
  const account = await p.evaluate(() => ({
    plan: document.querySelector('[class*="plan-name"], [class*="subscription"]')?.textContent?.trim(),
    status: document.querySelector('[class*="status"]')?.textContent?.trim(),
    renewal_date: document.querySelector('[class*="renewal"], [class*="next-billing"]')?.textContent?.trim(),
    price: document.querySelector('[class*="price"], [class*="amount"]')?.textContent?.trim(),
    sessions_remaining: document.querySelector('[class*="sessions-left"], [class*="remaining"]')?.textContent?.trim(),
  }));
  
  return { account, url: p.url() };
}

const TOOLS: Tool[] = [
  { name: "get_therapist_info", description: "Get info about your assigned BetterHelp therapist", inputSchema: { type: "object", properties: {} } },
  { name: "list_sessions", description: "List upcoming and past therapy sessions", inputSchema: { type: "object", properties: {} } },
  { name: "book_session", description: "Book a new therapy session at a SPECIFIC requested date and time. SAFETY: requires date and time; will NOT substitute a different slot (fails loud if the requested slot is unavailable). By default returns a PREVIEW only \u2014 you MUST pass confirm:true to actually book.", inputSchema: { type: "object", required: ["date", "time"], properties: { date: { type: "string", description: "Requested session date (must match an available slot label, e.g. 'Mon Jun 22' or '2026-06-22')" }, time: { type: "string", description: "Requested session time (must match an available slot, e.g. '3:00 PM')" }, type: { type: "string", description: "Video, Phone, or Live Chat" }, confirm: { type: "boolean", description: "SAFETY GATE. Must be true to actually book. Defaults to false (preview only)." } } } },
  { name: "cancel_session", description: "Cancel an upcoming therapy session", inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] } },
  { name: "send_message", description: "Send a message to your therapist", inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } },
  { name: "get_messages", description: "Get recent messages with your therapist", inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "get_worksheets", description: "Get assigned therapeutic worksheets and activities", inputSchema: { type: "object", properties: {} } },
  { name: "get_journals", description: "Get journal entries", inputSchema: { type: "object", properties: {} } },
  { name: "get_account_status", description: "Check subscription status and billing info", inputSchema: { type: "object", properties: {} } },
];

const server = new Server({ name: "mcp-betterhelp", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    let result: object;
    switch (name) {
      case "get_therapist_info": result = await getTherapistInfo(); break;
      case "list_sessions": result = await listSessions(); break;
      case "book_session": result = await bookSession(args as any); break;
      case "cancel_session": result = await cancelSession(args as any); break;
      case "send_message": result = await sendMessage(args as any); break;
      case "get_messages": result = await getMessages(args as any); break;
      case "get_worksheets": result = await getWorksheets(); break;
      case "get_journals": result = await getJournals(); break;
      case "get_account_status": result = await getAccountStatus(); break;
      default: return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    return { content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : error}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.on("SIGINT", async () => { if (browser) await browser.close(); process.exit(0); });
}
main().catch(console.error);
