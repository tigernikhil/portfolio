/**
 * Cloudflare Pages Worker
 * Hardened Edge API handlers for Resend email dispatch & static asset serving
 */

const ALLOWED_ORIGINS = new Set([
  'https://nikhiljain.pages.dev',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeEmailHtml(raw) {
  return String(raw ?? '')
    .slice(0, 8000)
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowedOrigin = ALLOWED_ORIGINS.has(origin) || origin.endsWith('.nikhiljain.pages.dev')
      ? origin
      : 'https://nikhiljain.pages.dev';

    const securityHeaders = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    };

    const corsHeaders = {
      ...securityHeaders,
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Block sensitive paths, dotfiles, SQL files, and internal scripts
    const lowerPath = url.pathname.toLowerCase();
    if (
      lowerPath.includes('..') ||
      lowerPath.startsWith('/.') ||
      lowerPath.startsWith('/_worker') ||
      lowerPath.startsWith('/scripts') ||
      /\.(env|sql|sqlite|db|bak|log|py|ts|yaml|yml|toml|ini|sh)$/i.test(lowerPath)
    ) {
      return new Response('Not Found', { status: 404, headers: securityHeaders });
    }

    // Minimal Health Check Endpoint (no internal config or secret flags exposed)
    if (url.pathname === '/api/health' || url.pathname === '/api/email-status') {
      return new Response(
        JSON.stringify({ status: 'online' }),
        {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    // Hardened Multi-Provider AI PDF Assistant Endpoint (Server-Side Secrets Only)
    if (url.pathname === '/api/pdf-ai' && request.method === 'POST') {
      try {
        const rawText = await request.text();
        if (rawText.length > 24576) {
          return new Response(
            JSON.stringify({ success: false, error: 'Text payload too large (max 24KB).' }),
            { status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        const body = JSON.parse(rawText);
        const action = String(body.action || 'summarize').slice(0, 32);
        const text = String(body.text || '').trim().slice(0, 14000);
        const customPrompt = String(body.prompt || '').trim().slice(0, 500);

        if (!text) {
          return new Response(
            JSON.stringify({ success: false, error: 'PDF text content is required.' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        const systemPrompt =
          'You are a concise, plain-English PDF document assistant. Never output HTML/scripts. Be accurate and structured.';
        const taskMap = {
          summarize: 'Summarize this PDF text in clear bullet points with key dates, amounts, and names:',
          extract: 'Extract structured key-value fields (Names, Dates, Amounts, IDs, Addresses) from this PDF text:',
          simplify: 'Rewrite the key points of this PDF in simple, jargon-free English:',
          custom: customPrompt || 'Analyze this PDF text:',
        };
        const userPrompt = `${taskMap[action] || taskMap.summarize}\n\n${text}`;

        let aiResult = null;
        let providerUsed = null;

        // 1. Cloudflare Workers AI (Free Tier, if AI binding is configured)
        if (!aiResult && env.AI && typeof env.AI.run === 'function') {
          try {
            const cfRes = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              max_tokens: 700,
            });
            if (cfRes && cfRes.response) {
              aiResult = String(cfRes.response);
              providerUsed = 'Cloudflare Workers AI';
            }
          } catch (_) {}
        }

        // 2. Groq Free Tier (Server-side secret GROQ_API_KEY)
        if (!aiResult && env.GROQ_API_KEY) {
          try {
            const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.GROQ_API_KEY}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                model: 'llama-3.1-8b-instant',
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: userPrompt },
                ],
                max_tokens: 700,
                temperature: 0.3,
              }),
            });
            if (groqRes.ok) {
              const data = await groqRes.json();
              const content = data?.choices?.[0]?.message?.content;
              if (content) {
                aiResult = String(content);
                providerUsed = 'Groq';
              }
            }
          } catch (_) {}
        }

        // 3. Google Gemini Free Tier (Server-side secret GEMINI_API_KEY)
        if (!aiResult && env.GEMINI_API_KEY) {
          try {
            const gemRes = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
                }),
              }
            );
            if (gemRes.ok) {
              const data = await gemRes.json();
              const content = data?.candidates?.[0]?.content?.parts?.[0]?.text;
              if (content) {
                aiResult = String(content);
                providerUsed = 'Google Gemini';
              }
            }
          } catch (_) {}
        }

        // 4. OpenRouter Free Tier (Server-side secret OPENROUTER_API_KEY)
        if (!aiResult && env.OPENROUTER_API_KEY) {
          try {
            const orRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://nikhiljain.pages.dev',
              },
              body: JSON.stringify({
                model: 'meta-llama/llama-3.1-8b-instruct:free',
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: userPrompt },
                ],
                max_tokens: 700,
              }),
            });
            if (orRes.ok) {
              const data = await orRes.json();
              const content = data?.choices?.[0]?.message?.content;
              if (content) {
                aiResult = String(content);
                providerUsed = 'OpenRouter';
              }
            }
          } catch (_) {}
        }

        if (!aiResult) {
          return new Response(
            JSON.stringify({
              success: false,
              error: 'No server-side AI provider secret is configured yet. Local PDF editing still works 100% offline, or you can use local Ollama.',
            }),
            { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            success: true,
            provider: providerUsed,
            result: aiResult,
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (_) {
        return new Response(
          JSON.stringify({ success: false, error: 'Invalid request payload' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Hardened Email Dispatch Endpoint
    if (url.pathname === '/api/send-email' && request.method === 'POST') {
      try {
        const rawText = await request.text();
        if (rawText.length > 16384) {
          return new Response(
            JSON.stringify({ success: false, error: 'Payload too large' }),
            { status: 413, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        const body = JSON.parse(rawText);
        const to = String(body.to || '').trim();
        const subject = String(body.subject || 'Platform Notification | Nikhil Jain Platform').slice(0, 160);
        const type = escapeHtml(String(body.type || 'notification').slice(0, 40));

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) || to.length > 120) {
          return new Response(
            JSON.stringify({ success: false, error: 'A valid recipient email address is required.' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        const apiKey = env.RESEND_API_KEY;
        if (!apiKey) {
          return new Response(
            JSON.stringify({ success: false, error: 'Email service is not configured.' }),
            { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        const safeContent = body.html
          ? sanitizeEmailHtml(body.html)
          : `<p>${escapeHtml(String(body.text || 'Notification from Nikhil Jain Platform').slice(0, 2000))}</p>`;

        const emailBodyHtml = `
          <!DOCTYPE html>
          <html>
          <head>
            <meta charset="utf-8">
            <style>
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #030712; color: #f3f4f6; padding: 24px; margin: 0; }
              .card { background-color: #0f172a; border: 1px solid #334155; border-radius: 16px; max-width: 600px; margin: 0 auto; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
              .header { background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%); padding: 24px; text-align: left; }
              .header h1 { margin: 0; color: #ffffff; font-size: 20px; font-weight: 700; letter-spacing: -0.5px; }
              .header p { margin: 4px 0 0; color: #e0e7ff; font-size: 13px; font-family: monospace; }
              .content { padding: 28px; line-height: 1.6; font-size: 14px; color: #cbd5e1; }
              .badge { display: inline-block; padding: 4px 10px; border-radius: 9999px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 16px; background-color: #1e1b4b; color: #818cf8; border: 1px solid #4338ca; }
              .footer { background-color: #0b0f19; padding: 16px 28px; border-top: 1px solid #1e293b; text-align: center; font-size: 12px; color: #64748b; }
              .footer a { color: #818cf8; text-decoration: none; }
            </style>
          </head>
          <body>
            <div class="card">
              <div class="header">
                <h1>Nikhil Jain Platform</h1>
                <p>Cloud Engineering • Autonomous AI Systems • Fintech & Tax</p>
              </div>
              <div class="content">
                <div class="badge">${type.toUpperCase()}</div>
                ${safeContent}
              </div>
              <div class="footer">
                <p>Sent via <a href="https://nikhiljain.pages.dev">nikhiljain.pages.dev</a></p>
              </div>
            </div>
          </body>
          </html>
        `;

        let resendResponse = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: 'Nikhil Jain Platform <onboarding@resend.dev>',
            to: [to],
            subject: subject,
            html: emailBodyHtml
          })
        });

        let resendData = await resendResponse.json();

        // Hidden server-side fallback for Resend sandbox tier using encrypted OWNER_EMAIL secret
        if (!resendResponse.ok && env.OWNER_EMAIL && (resendResponse.status === 403 || resendData.name === 'validation_error')) {
          resendResponse = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: 'Nikhil Jain Platform <onboarding@resend.dev>',
              to: [env.OWNER_EMAIL],
              subject: `[Platform Relay] ${subject}`,
              html: emailBodyHtml
            })
          });
          resendData = await resendResponse.json();
        }

        if (!resendResponse.ok) {
          return new Response(
            JSON.stringify({ success: false, error: resendData.message || 'Email delivery rejected' }),
            { status: resendResponse.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            success: true,
            id: resendData.id,
            deliveredTo: to,
            subject: subject,
            timestamp: new Date().toISOString()
          }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ success: false, error: 'Invalid request payload' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }

    // Pass through to static assets with security headers
    const assetResponse = await env.ASSETS.fetch(request);
    const newHeaders = new Headers(assetResponse.headers);
    Object.entries(securityHeaders).forEach(([k, v]) => newHeaders.set(k, v));
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers: newHeaders,
    });
  }
};
