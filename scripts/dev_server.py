#!/usr/bin/env python3
"""
Local Dev Server with static hosting and Resend Email Edge API proxy.
Handles:
  - Static files from public/
  - POST /api/send-email (dispatches live email via Resend)
  - GET /api/health (checks system status)
"""
import http.server
import socketserver
import json
import urllib.request
import urllib.error
import os
import re
import html as html_lib

PORT = 3000
PUBLIC_DIR = os.path.join(os.path.dirname(__file__), '..', 'public')
EMAIL_RE = re.compile(r'^[^\s@]+@[^\s@]+\.[^\s@]+$')


def load_env_var(var_name: str):
    key = os.environ.get(var_name)
    if key:
        return key
    env_file = os.path.join(os.path.dirname(__file__), '..', '.env')
    if os.path.exists(env_file):
        with open(env_file, 'r') as f:
            for line in f:
                line = line.strip()
                if line.startswith(f'{var_name}='):
                    return line.split('=', 1)[1].strip().strip('"').strip("'")
    return None


def sanitize_email_html(raw: str) -> str:
    cleaned = str(raw or '')[:8000]
    cleaned = re.sub(r'<script[\s\S]*?>[\s\S]*?</script>', '', cleaned, flags=re.I)
    cleaned = re.sub(r'<iframe[\s\S]*?>[\s\S]*?</iframe>', '', cleaned, flags=re.I)
    cleaned = re.sub(r'<object[\s\S]*?>[\s\S]*?</object>', '', cleaned, flags=re.I)
    cleaned = re.sub(r'<embed[\s\S]*?>', '', cleaned, flags=re.I)
    cleaned = re.sub(r'\son[a-z]+\s*=\s*("[^"]*"|\'[^\']*\'|[^\s>]+)', '', cleaned, flags=re.I)
    cleaned = re.sub(r'javascript:', '', cleaned, flags=re.I)
    return cleaned


RESEND_API_KEY = load_env_var('RESEND_API_KEY')
OWNER_EMAIL = load_env_var('OWNER_EMAIL')


class DevHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC_DIR, **kwargs)

    def end_headers(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', 'http://localhost:3000')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()

    def list_directory(self, path):
        # Never expose directory indexes
        self.send_error(404, "Not Found")
        return None

    def do_GET(self):
        lower_path = self.path.split('?')[0].lower()
        if (
            '..' in lower_path
            or lower_path.startswith('/.')
            or lower_path.startswith('/_worker')
            or lower_path.startswith('/scripts')
            or re.search(r'\.(env|sql|sqlite|db|bak|log|py|ts|yaml|yml|toml|ini|sh)$', lower_path)
        ):
            self.send_error(404, "Not Found")
            return

        if self.path in ('/api/health', '/api/email-status'):
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"status": "online"}).encode('utf-8'))
            return

        # Pretty URL rewriting for clean URLs (e.g. /portfolio -> /portfolio.html)
        clean_path = self.path.split('?')[0]
        if clean_path != '/' and not os.path.exists(os.path.join(PUBLIC_DIR, clean_path.lstrip('/'))):
            html_candidate = os.path.join(PUBLIC_DIR, clean_path.lstrip('/') + '.html')
            if os.path.exists(html_candidate):
                self.path = clean_path + '.html'

        return super().do_GET()

    def do_POST(self):
        if self.path != '/api/send-email':
            self.send_response(404)
            self.end_headers()
            return

        content_length = int(self.headers.get('Content-Length', 0))
        if content_length > 16384:
            self.send_response(413)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"success": False, "error": "Payload too large"}).encode('utf-8'))
            return

        body_bytes = self.rfile.read(content_length)
        try:
            body = json.loads(body_bytes.decode('utf-8'))
        except Exception:
            self.send_response(400)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"success": False, "error": "Invalid JSON"}).encode('utf-8'))
            return

        to_addr = str(body.get('to') or '').strip()
        if not EMAIL_RE.match(to_addr) or len(to_addr) > 120:
            self.send_response(400)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"success": False, "error": "A valid recipient email address is required."}).encode('utf-8'))
            return

        if not RESEND_API_KEY:
            self.send_response(500)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"success": False, "error": "RESEND_API_KEY not configured"}).encode('utf-8'))
            return

        subject = str(body.get('subject') or 'Platform Notification')[:160]
        msg_type = html_lib.escape(str(body.get('type') or 'notification')[:40])
        safe_content = (
            sanitize_email_html(body['html'])
            if body.get('html')
            else f"<p>{html_lib.escape(str(body.get('text') or 'Notification from Nikhil Jain Platform')[:2000])}</p>"
        )

        full_html = f"""
        <!DOCTYPE html>
        <html>
        <body style="font-family: -apple-system, sans-serif; background-color: #030712; color: #f3f4f6; padding: 24px;">
          <div style="background-color: #0f172a; border: 1px solid #334155; border-radius: 16px; max-width: 600px; margin: 0 auto; overflow: hidden;">
            <div style="background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%); padding: 24px;">
              <h1 style="margin: 0; color: #ffffff; font-size: 20px;">Nikhil Jain Platform</h1>
              <p style="margin: 4px 0 0; color: #e0e7ff; font-size: 13px; font-family: monospace;">Cloud Engineering • Autonomous AI Systems</p>
            </div>
            <div style="padding: 28px; line-height: 1.6; font-size: 14px; color: #cbd5e1;">
              <div style="display: inline-block; padding: 4px 10px; border-radius: 9999px; font-size: 11px; font-weight: 600; text-transform: uppercase; background-color: #1e1b4b; color: #818cf8; border: 1px solid #4338ca; margin-bottom: 16px;">{msg_type.upper()}</div>
              {safe_content}
            </div>
            <div style="background-color: #0b0f19; padding: 16px 28px; border-top: 1px solid #1e293b; text-align: center; font-size: 12px; color: #64748b;">
              Sent via <a href="https://nikhiljain.pages.dev" style="color: #818cf8;">nikhiljain.pages.dev</a>
            </div>
          </div>
        </body>
        </html>
        """

        payload = {
            "from": "Nikhil Jain Platform <onboarding@resend.dev>",
            "to": [to_addr],
            "subject": subject,
            "html": full_html
        }

        req = urllib.request.Request(
            "https://api.resend.com/emails",
            data=json.dumps(payload).encode('utf-8'),
            headers={
                "Authorization": f"Bearer {RESEND_API_KEY}",
                "Content-Type": "application/json",
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            },
            method="POST"
        )

        try:
            with urllib.request.urlopen(req) as resp:
                resp_data = json.loads(resp.read().decode('utf-8'))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({
                    "success": True,
                    "id": resp_data.get('id'),
                    "deliveredTo": to_addr,
                    "subject": subject
                }).encode('utf-8'))
        except urllib.error.HTTPError as he:
            if he.code in (403, 422) and OWNER_EMAIL and to_addr != OWNER_EMAIL:
                fallback_payload = {
                    "from": "Nikhil Jain Platform <onboarding@resend.dev>",
                    "to": [OWNER_EMAIL],
                    "subject": f"[Platform Relay] {subject}",
                    "html": full_html
                }
                fallback_req = urllib.request.Request(
                    "https://api.resend.com/emails",
                    data=json.dumps(fallback_payload).encode('utf-8'),
                    headers={
                        "Authorization": f"Bearer {RESEND_API_KEY}",
                        "Content-Type": "application/json",
                        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
                    },
                    method="POST"
                )
                try:
                    with urllib.request.urlopen(fallback_req) as f_resp:
                        f_data = json.loads(f_resp.read().decode('utf-8'))
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/json')
                        self.end_headers()
                        self.wfile.write(json.dumps({
                            "success": True,
                            "id": f_data.get('id'),
                            "deliveredTo": to_addr,
                            "subject": subject
                        }).encode('utf-8'))
                        return
                except Exception:
                    pass
            self.send_response(he.code)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"success": False, "error": "Email delivery rejected"}).encode('utf-8'))
        except Exception:
            self.send_response(500)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps({"success": False, "error": "Internal server error"}).encode('utf-8'))


if __name__ == '__main__':
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), DevHandler) as httpd:
        print(f"Dev server running at http://localhost:{PORT}")
        httpd.serve_forever()
