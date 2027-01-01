'use strict';
(function () {
  const token = new URLSearchParams(location.search).get('token') || '';
  const msg = document.getElementById('resetMsg');
  const btn = document.getElementById('resetBtn');
  document.getElementById('showPw').addEventListener('change', e => {
    document.getElementById('newPassword').type = e.target.checked ? 'text' : 'password';
  });
  if (!token) {
    msg.textContent = 'This reset link is missing its token. Request a new link from the login screen (Forgot password).';
    btn.disabled = true;
    return;
  }
  document.getElementById('resetForm').addEventListener('submit', async e => {
    e.preventDefault();
    const newPassword = document.getElementById('newPassword').value;
    if (newPassword.length < 8) { msg.textContent = 'New password must be at least 8 characters.'; return; }
    btn.disabled = true;
    msg.textContent = 'Resetting…';
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, newPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Reset failed. Request a new link.');
      msg.style.color = '#4ade80';
      msg.textContent = data.message + ' Redirecting to login…';
      setTimeout(() => { location.href = '/'; }, 1500);
    } catch (err) {
      msg.textContent = err.message;
      btn.disabled = false;
    }
  });
})();
