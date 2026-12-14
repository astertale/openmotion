import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeLocalEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 320 || !EMAIL_RE.test(email)) return null;
  return email;
}

export function validateLocalPassword(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length < 8 || value.length > 128) return null;
  if (value.length > 200 || new TextEncoder().encode(value).byteLength > 256) return null;
  return value;
}

export function normalizeLocalDisplayName(value: unknown, email: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return (name || email.split('@')[0] || 'User').slice(0, 80);
}

export function hashLocalPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyLocalPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p)) return false;
  if (n > SCRYPT_N || n < 1024 || r < 1 || r > 32 || p < 1 || p > 4) return false;
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (salt.byteLength === 0 || expected.byteLength === 0) return false;
  const actual = scryptSync(password, salt, expected.byteLength, {
    N: n,
    r,
    p,
    maxmem: 64 * 1024 * 1024,
  });
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** Server-rendered account page for AUTH_MODE=local: sign in or create a local account. */
export function renderLocalAuthHtml(options: { returnTo: string; mode?: 'login' | 'register' }): string {
  const mode = options.mode === 'register' ? 'register' : 'login';
  const returnTo = jsonForScript(options.returnTo);
  const registerHidden = mode === 'register' ? '' : ' hidden';
  const loginHidden = mode === 'login' ? '' : ' hidden';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenMotion 账号</title>
<style>
  :root { color-scheme: dark; --bg: #111214; --panel: #1b1d21; --border: #2c3037; --text: #f3f4f6; --muted: #9ca3af; --accent: #f5c542; --danger: #f87171; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: radial-gradient(circle at top, #1f232b, var(--bg) 55%); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { width: min(420px, 100%); background: var(--panel); border: 1px solid var(--border); border-radius: 16px; padding: 28px; box-shadow: 0 24px 80px rgba(0,0,0,.35); }
  h1 { margin: 0 0 6px; font-size: 20px; }
  p.sub { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; margin-bottom: 18px; background: #14161a; border: 1px solid var(--border); border-radius: 10px; }
  .tabs button { appearance: none; border: 0; border-radius: 8px; padding: 8px 10px; background: transparent; color: var(--muted); font: inherit; cursor: pointer; }
  .tabs button[aria-selected="true"] { background: #2a2e36; color: var(--text); font-weight: 600; }
  form { display: grid; gap: 12px; }
  label { display: grid; gap: 5px; color: var(--muted); font-size: 12px; }
  input { width: 100%; border: 1px solid var(--border); border-radius: 9px; background: #121418; color: var(--text); padding: 10px 12px; font: inherit; outline: none; }
  input:focus { border-color: var(--accent); }
  button.submit { margin-top: 4px; border: 0; border-radius: 9px; background: var(--accent); color: #1a1608; padding: 10px 14px; font: inherit; font-weight: 700; cursor: pointer; }
  button.submit:disabled { opacity: .6; cursor: wait; }
  .error { min-height: 18px; color: var(--danger); font-size: 12px; }
  .hint { margin-top: 14px; color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>OpenMotion 账号</h1>
  <p class="sub">登录或创建本地账号以使用独立工作区与项目数据。</p>
  <div class="tabs" role="tablist">
    <button type="button" role="tab" id="tab-login" aria-selected="${mode === 'login'}" aria-controls="form-login">登录</button>
    <button type="button" role="tab" id="tab-register" aria-selected="${mode === 'register'}" aria-controls="form-register">注册</button>
  </div>
  <form id="form-login"${loginHidden} novalidate>
    <label>邮箱<input name="email" type="email" autocomplete="email" required></label>
    <label>密码<input name="password" type="password" autocomplete="current-password" required minlength="8"></label>
    <div class="error" data-error></div>
    <button class="submit" type="submit">登录</button>
  </form>
  <form id="form-register"${registerHidden} novalidate>
    <label>显示名称（可选）<input name="displayName" type="text" autocomplete="name" maxlength="80"></label>
    <label>邮箱<input name="email" type="email" autocomplete="email" required></label>
    <label>密码（至少 8 位）<input name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="128"></label>
    <div class="error" data-error></div>
    <button class="submit" type="submit">创建账号</button>
  </form>
  <p class="hint">每个账号拥有独立工作区；TokenHub 密钥由服务端统一配置。</p>
</main>
<script>
(() => {
  const returnTo = ${returnTo};
  const tabs = [document.getElementById('tab-login'), document.getElementById('tab-register')];
  const forms = { login: document.getElementById('form-login'), register: document.getElementById('form-register') };
  function show(mode) {
    for (const key of ['login', 'register']) {
      forms[key].hidden = key !== mode;
      tabs[key === 'login' ? 0 : 1].setAttribute('aria-selected', String(key === mode));
    }
  }
  tabs[0].addEventListener('click', () => show('login'));
  tabs[1].addEventListener('click', () => show('register'));
  async function submit(event, endpoint) {
    event.preventDefault();
    const form = event.currentTarget;
    const errorBox = form.querySelector('[data-error]');
    const button = form.querySelector('button.submit');
    errorBox.textContent = '';
    const data = Object.fromEntries(new FormData(form).entries());
    if (endpoint === 'register' && !data.displayName) delete data.displayName;
    button.disabled = true;
    try {
      const response = await fetch('/auth/local/' + endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...data, returnTo }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || '请求失败');
      window.location.assign(typeof body.returnTo === 'string' ? body.returnTo : returnTo);
    } catch (error) {
      errorBox.textContent = error instanceof Error ? error.message : String(error);
      button.disabled = false;
    }
  }
  forms.login.addEventListener('submit', event => submit(event, 'login'));
  forms.register.addEventListener('submit', event => submit(event, 'register'));
})();
</script>
</body>
</html>`;
}
