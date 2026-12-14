// Popup: shows the last check, runs a manual check, stores the Worker key.
const $ = id => document.getElementById(id);

function render(st) {
  if (!st) { $('otps').innerHTML = '<p class="muted">Not checked yet.</p>'; return; }
  $('otps').innerHTML = ['VLDD', 'XDQP'].map(loc => {
    const otp = st.otps && st.otps[loc];
    const err = st.errors && st.errors[loc];
    const n = st.counts && st.counts[loc] != null ? ' · ' + st.counts[loc] + ' returns' : '';
    return '<div class="otp"><span>' + loc + n + '</span>' +
      (otp ? '<b>' + otp + '</b>' : '<span class="err">' + (err || '-') + '</span>') + '</div>';
  }).join('');
  $('worker').textContent = st.worker || '';
  $('at').textContent = 'Last check: ' + new Date(st.at).toLocaleString('en-IN');
}

chrome.storage.local.get(['lastStatus', 'otpKey']).then(d => {
  render(d.lastStatus);
  if (d.otpKey) $('key').placeholder = 'key saved ✓';
});

$('check').onclick = async () => {
  $('check').textContent = 'Checking…';
  const st = await chrome.runtime.sendMessage({ type: 'checkNow' });
  render(st);
  $('check').textContent = 'Check now';
};

$('save').onclick = async () => {
  const v = $('key').value.trim();
  if (!v) return;
  await chrome.storage.local.set({ otpKey: v });
  $('key').value = '';
  $('key').placeholder = 'key saved ✓';
};
