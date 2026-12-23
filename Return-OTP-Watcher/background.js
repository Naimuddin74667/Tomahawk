// Tomahawk Return OTP Watcher — background service worker.
// Every 15 min, and again at 12:25 PM IST just before the group message:
// read the day's return OTP from both Seller Flex portals (uses this
// browser's login cookies — Chrome or Brave), then POST both to the Worker.
// The Worker decides whether anything changed and sends the WhatsApp.

const WORKER_URL = 'https://tomahawk-returns.naimuddin.workers.dev/?action=returnOtpSave';
// Each portal: OTP endpoint + today's arriving returns list.
const PORTALS = {
  VLDD: 'https://sellerflex.amazon.in',
  XDQP: 'https://smarthub.amazon.in'
};
const ALARM = 'rotp-check';
const EVERY_MIN = 15;
const DAILY_ALARM = 'rotp-daily';   // 12:25 PM IST = 06:55 UTC

chrome.runtime.onInstalled.addListener(setupAlarm);
chrome.runtime.onStartup.addListener(setupAlarm);
chrome.alarms.onAlarm.addListener(a => { if (a.name === ALARM || a.name === DAILY_ALARM) runCheck('alarm'); });
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'checkNow') { runCheck('manual').then(reply); return true; }
});

function setupAlarm() {
  chrome.alarms.create(ALARM, { periodInMinutes: EVERY_MIN, delayInMinutes: 0.1 });
  chrome.alarms.create(DAILY_ALARM, { when: nextDailyRun(Date.now()), periodInMinutes: 24 * 60 });
}

// Next 12:25 PM India time, whatever time zone the PC is set to.
function nextDailyRun(now) {
  const d = new Date(now);
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 55);
  return t > now ? t : t + 24 * 60 * 60 * 1000;
}

// Returns the OTP string, or throws if the portal isn't logged in.
async function readOtp(url) {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
  const text = (await res.text()).trim().replace(/^"|"$/g, '');
  if (!res.ok) throw new Error('HTTP ' + res.status + ' (login expired?)');
  if (!/^\d{4,8}$/.test(text)) throw new Error('No OTP in reply (login expired?)');
  return text;
}

// Today's arriving returns: [{ trackingId, orderId, ... }]. Empty list on failure.
async function readReturns(base) {
  const res = await fetch(base + '/api/returns/tracking-ids', { credentials: 'include', cache: 'no-store' });
  if (!res.ok) throw new Error('returns HTTP ' + res.status);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('returns: unexpected reply');
  return data.map(r => ({ trackingId: r.trackingId, orderId: r.orderId }));
}

async function runCheck(trigger) {
  const { otpKey } = await chrome.storage.local.get('otpKey');
  const otps = {}, errors = {}, returns = {};
  for (const [loc, base] of Object.entries(PORTALS)) {
    try { otps[loc] = await readOtp(base + '/api/returns/otp'); }
    catch (e) { errors[loc] = e.message; continue; }
    try { returns[loc] = await readReturns(base); } catch (e) { /* OTP still useful without the list */ }
  }
  const counts = {};
  Object.keys(returns).forEach(loc => { counts[loc] = returns[loc].length; });
  const status = { at: new Date().toISOString(), trigger, otps, errors, counts, worker: null };
  if (!otpKey) {
    status.worker = 'No key saved — open the extension and paste the key';
  } else {
    try {
      const res = await fetch(WORKER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Otp-Key': otpKey },
        body: JSON.stringify({ action: 'returnOtpSave', otps, errors, returns })
      });
      const data = await res.json().catch(() => ({}));
      status.worker = data.ok
        ? (data.note || 'Saved')
        : ('Worker error: ' + (data.error || res.status));
    } catch (e) {
      status.worker = 'Worker unreachable: ' + e.message;
    }
  }
  await chrome.storage.local.set({ lastStatus: status });
  const bad = Object.keys(errors).length > 0;
  chrome.action.setBadgeText({ text: bad ? '!' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  return status;
}
