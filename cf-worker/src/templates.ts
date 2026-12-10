import { ServiceStats } from "./types";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeCssUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return u.toString().replace(/['"\\()]/g, "");
  } catch {
    return "";
  }
}

function renderGaSnippet(gaId?: string): string {
  const id = (gaId ?? "").trim();
  if (!id) return "";
  const safeId = escapeHtml(id);
  return `
    <script async src="https://www.googletagmanager.com/gtag/js?id=${safeId}"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      gtag('js', new Date());
      gtag('config', '${safeId}');
    </script>`;
}

function renderMonetagMeta(metaContent?: string): string {
  const content = (metaContent ?? "").trim();
  if (!content) return "";
  return `<meta name="monetag" content="${escapeHtml(content)}">`;
}

export interface IndexPageParams {
  domain: string;
  stats: ServiceStats;
  bgLink: string;
  gaId?: string;
  monetagMeta?: string;
  monetagIndexScript?: string;
}

export function renderIndexPage(p: IndexPageParams): string {
  const safeDomain = escapeHtml(p.domain);
  const safeBg = p.bgLink ? sanitizeCssUrl(p.bgLink) : "";
  const bgStyle = safeBg
    ? `background: linear-gradient(rgba(10,14,22,.58), rgba(10,14,22,.68)), url('${safeBg}') no-repeat center center fixed; background-size: cover;`
    : `background: radial-gradient(circle at top, #1e293b, #0f172a 70%);`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230f172a'/%3E%3Ctext x='16' y='22' text-anchor='middle' font-size='18' font-family='monospace' fill='%2384cc16'%3EY%3C/text%3E%3C/svg%3E" />
  <title>Yasuser - URL Shortener</title>
  ${renderMonetagMeta(p.monetagMeta)}
  ${renderGaSnippet(p.gaId)}
  <style>
    * { box-sizing: border-box; }
    html {
      margin: 0;
      min-height: 100%;
      background: #0f172a;
    }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      color: #f8fafc;
      ${bgStyle}
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 28px 16px;
    }
    .card {
      width: 100%;
      max-width: 680px;
      background: rgba(15, 23, 42, 0.72);
      backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 14px;
      padding: 28px 24px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    }
    h1 { margin: 0 0 10px; text-align: center; font-size: 2rem; letter-spacing: 1px; }
    .badges { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-bottom: 12px; }
    .badge {
      display: inline-flex;
      border-radius: 6px;
      overflow: hidden;
      font-size: 12px;
      line-height: 1;
    }
    .badge span:first-child { background: #334155; padding: 5px 8px; color: #e2e8f0; }
    .badge span:last-child { background: #2563eb; padding: 5px 8px; color: #fff; font-weight: 700; }
    .badge.req span:last-child { background: #ca8a04; }
    .subtitle { text-align: center; color: #cbd5e1; margin: 0 0 20px; font-size: 14px; }
    .input-row { display: flex; gap: 8px; flex-wrap: wrap; }
    input[type="text"] {
      flex: 1;
      min-width: 200px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.25);
      background: rgba(255, 255, 255, 0.96);
      color: #0f172a;
      font-size: 14px;
      outline: none;
    }
    input.error { border-color: #ef4444; box-shadow: 0 0 0 2px rgba(239,68,68,.35); }
    button {
      padding: 10px 16px;
      border: none;
      border-radius: 8px;
      background: #84cc16;
      color: #0f172a;
      font-weight: 700;
      cursor: pointer;
      font-size: 14px;
    }
    button:hover { filter: brightness(1.06); }
    button.secondary { background: #334155; color: #f8fafc; }
    .msg { min-height: 20px; margin-top: 8px; font-size: 13px; color: #fca5a5; text-align: center; }
    .msg.ok { color: #86efac; }
    pre {
      margin: 20px 0 0;
      padding: 14px;
      background: rgba(2, 6, 23, 0.72);
      border-radius: 10px;
      overflow-x: auto;
      font-size: 12px;
      line-height: 1.55;
      color: #cbd5e1;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    footer {
      margin-top: 20px;
      text-align: center;
      font-size: 13px;
      color: #cbd5e1;
    }
    footer a { color: #93c5fd; text-decoration: none; }
    footer a:hover { text-decoration: underline; }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      20%, 60% { transform: translateX(-6px); }
      40%, 80% { transform: translateX(6px); }
    }
    .shake { animation: shake 0.35s ease; }
  </style>
</head>
<body>
  <main class="card">
    <h1>yasuser</h1>
    <div class="badges">
      <div class="badge"><span>Short URL</span><span>${p.stats.shortened}</span></div>
      <div class="badge req"><span>Requests</span><span>${p.stats.visited}</span></div>
    </div>
    <p class="subtitle">Yet another self-hosted URL shortener.</p>

    <div class="input-row">
      <input type="text" id="url" placeholder="${safeDomain}" autocomplete="off" />
      <button id="go" type="button">GO</button>
      <button id="copy" type="button" hidden>Copy</button>
      <button id="reset" type="button" class="secondary" hidden>Reset</button>
    </div>
    <div id="msg" class="msg"></div>

    <pre>curl ${safeDomain} \\
    -d "https://your.long.domain.com/and/the/long/path"

curl ${safeDomain} \\
    -d "https://your.long.domain.com/and/the/long/path" \\
    -H "custom: MY_CUSTOM_SHORT_URL"

curl ${safeDomain} \\
    -d "https://your.long.domain.com/and/the/long/path" \\
    -H "CUSTOM: MY_CUSTOM_SHORT_URL" \\
    -H "TTL: 10m"</pre>

    <footer>
      ${safeDomain} | <a href="https://github.com/wrfly/yasuser" target="_blank" rel="noopener noreferrer">@yasuser</a>
    </footer>
  </main>

  <script>
    (function () {
      var urlBox = document.getElementById('url');
      var goBtn = document.getElementById('go');
      var copyBtn = document.getElementById('copy');
      var resetBtn = document.getElementById('reset');
      var msgEl = document.getElementById('msg');

      function showMsg(text, ok) {
        msgEl.textContent = text || '';
        msgEl.className = ok ? 'msg ok' : 'msg';
      }

      function shakeBox() {
        urlBox.classList.remove('shake');
        void urlBox.offsetWidth;
        urlBox.classList.add('shake', 'error');
      }

      async function shorten() {
        var longURL = urlBox.value.trim();
        if (!longURL) return;
        urlBox.classList.remove('error');
        showMsg('');
        goBtn.disabled = true;
        try {
          var res = await fetch('/', { method: 'POST', body: longURL });
          var text = (await res.text()).trim();
          if (!res.ok) {
            showMsg(text || 'Request failed', false);
            shakeBox();
          } else {
            urlBox.value = text;
            urlBox.readOnly = true;
            goBtn.hidden = true;
            copyBtn.hidden = false;
            resetBtn.hidden = false;
            showMsg('Short URL ready!', true);
          }
        } catch (err) {
          showMsg('Network error', false);
          shakeBox();
        } finally {
          goBtn.disabled = false;
        }
      }

      function reset() {
        urlBox.value = '';
        urlBox.readOnly = false;
        urlBox.classList.remove('error');
        goBtn.hidden = false;
        copyBtn.hidden = true;
        copyBtn.textContent = 'Copy';
        resetBtn.hidden = true;
        showMsg('');
        urlBox.focus();
      }

      async function copy() {
        urlBox.select();
        try {
          await navigator.clipboard.writeText(urlBox.value);
        } catch (_) {
          document.execCommand('copy');
        }
        copyBtn.textContent = 'Copied!';
      }

      goBtn.addEventListener('click', shorten);
      resetBtn.addEventListener('click', reset);
      copyBtn.addEventListener('click', copy);
      urlBox.addEventListener('click', function () { urlBox.select(); });
      urlBox.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          if (!goBtn.hidden) shorten();
          else copy();
        }
      });
    })();
  </script>
  ${p.monetagIndexScript ?? ""}
</body>
</html>`;
}

export interface InterstitialPageParams {
  targetURL: string;
  domain: string;
  delaySeconds: number;
  gaId?: string;
  monetagMeta?: string;
  monetagAdScript?: string;
}

export function renderInterstitialPage(p: InterstitialPageParams): string {
  const safeTargetAttr = escapeHtml(p.targetURL);
  const safeDomain = escapeHtml(p.domain);
  const delay = Math.max(1, Math.min(30, Math.floor(p.delaySeconds)));

  let targetHost = p.targetURL;
  try {
    targetHost = new URL(p.targetURL).host;
  } catch {
    // fallback to raw string (escaped below)
  }
  const safeTargetHost = escapeHtml(targetHost);
  // JSON.stringify safely escapes quotes, backslashes, and we also escape '<' to prevent </script> breakout.
  const targetJson = JSON.stringify(p.targetURL).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230f172a'/%3E%3Ctext x='16' y='22' text-anchor='middle' font-size='18' font-family='monospace' fill='%2384cc16'%3EY%3C/text%3E%3C/svg%3E" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="strict-origin-when-cross-origin" />
  <title>正在跳转 - Yasuser</title>
  <noscript><meta http-equiv="refresh" content="${delay};url=${safeTargetAttr}" /></noscript>
  ${renderMonetagMeta(p.monetagMeta)}
  ${renderGaSnippet(p.gaId)}
  <style>
    * { box-sizing: border-box; }
    html {
      margin: 0;
      min-height: 100%;
      background: #0f172a;
    }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top, #1e293b, #0f172a 75%);
      color: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
    }
    .box {
      width: 100%;
      max-width: 520px;
      background: rgba(15, 23, 42, 0.85);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 16px;
      padding: 28px 24px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.4);
    }
    .ring {
      width: 64px;
      height: 64px;
      margin: 0 auto 16px;
      border-radius: 50%;
      border: 4px solid rgba(132, 204, 22, 0.25);
      border-top-color: #84cc16;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 24px;
      font-weight: 700;
      color: #a3e635;
    }
    h1 { margin: 0 0 8px; font-size: 1.25rem; }
    .hint { color: #94a3b8; font-size: 14px; margin: 0 0 16px; }
    .dest {
      background: rgba(2, 6, 23, 0.7);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 18px;
      word-break: break-all;
      font-size: 13px;
      color: #e2e8f0;
    }
    .dest .host {
      display: block;
      font-size: 15px;
      font-weight: 700;
      color: #38bdf8;
      margin-bottom: 4px;
    }
    .progress-track {
      height: 6px;
      background: rgba(255, 255, 255, 0.1);
      border-radius: 999px;
      overflow: hidden;
      margin-bottom: 20px;
    }
    .progress-bar {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #84cc16, #22c55e);
      transition: width 1s linear;
    }
    .actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
    .btn {
      display: inline-block;
      padding: 10px 20px;
      border-radius: 8px;
      text-decoration: none;
      font-weight: 600;
      font-size: 14px;
      background: #84cc16;
      color: #0f172a;
    }
    .btn:hover { filter: brightness(1.06); }
    .btn.secondary { background: #334155; color: #f8fafc; }
    .footer {
      margin-top: 20px;
      font-size: 12px;
      color: #64748b;
    }
    .footer a { color: #94a3b8; text-decoration: none; }
  </style>
</head>
<body>
  <main class="box">
    <div class="ring"><span id="countdown" aria-live="polite">${delay}</span></div>
    <h1>即将离开当前站点</h1>
    <p class="hint">页面将在 <strong id="countdown-text">${delay}</strong> 秒后自动跳转至目标网站，请注意账号与链接安全。</p>

    <div class="dest">
      <span class="host">${safeTargetHost}</span>
      <span>${safeTargetAttr}</span>
    </div>

    <div class="progress-track">
      <div id="bar" class="progress-bar"></div>
    </div>

    <div class="actions">
      <a id="go-now" class="btn" href="${safeTargetAttr}" rel="noopener noreferrer">立即跳转</a>
      <a class="btn secondary" href="${safeDomain}/">返回首页</a>
    </div>

    <div class="footer">
      Powered by <a href="${safeDomain}/">Yasuser</a>
    </div>
  </main>

  <script>
    (function () {
      var target = ${targetJson};
      var total = ${delay};
      var remaining = total;
      var numEl = document.getElementById('countdown');
      var textEl = document.getElementById('countdown-text');
      var barEl = document.getElementById('bar');

      function updateProgress(elapsed) {
        var pct = Math.min(100, Math.round((elapsed / total) * 100));
        barEl.style.width = pct + '%';
      }

      void barEl.offsetWidth;
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          updateProgress(1);
        });
      });

      var timer = setInterval(function () {
        remaining -= 1;
        if (remaining <= 0) {
          clearInterval(timer);
          numEl.textContent = '0';
          textEl.textContent = '0';
          updateProgress(total);
          window.location.replace(target);
          return;
        }
        numEl.textContent = String(remaining);
        textEl.textContent = String(remaining);
        updateProgress(total - remaining + 1);
      }, 1000);
    })();
  </script>
  ${p.monetagAdScript ?? ""}
</body>
</html>`;
}
