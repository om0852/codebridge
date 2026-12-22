export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export const STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f5;--card:#fff;--ink:#1c211e;--dim:#5b655f;--line:#dbe0dc;--go:#17613f;--on:#fff;--bad:#a32626}
@media(prefers-color-scheme:dark){:root{--bg:#141715;--card:#1d211f;--ink:#e8ece9;--dim:#9ba69f;--line:#343a37;--go:#7fd0a5;--on:#10201a;--bad:#ff9c93}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:40px 16px}h1{font-size:26px;line-height:1.25;margin:0 0 16px}h2{font-size:18px;margin:32px 0 8px}
p{margin:0 0 12px}.dim{color:var(--dim)}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px;margin-bottom:12px}
.row{display:flex;gap:12px;justify-content:space-between;align-items:center;flex-wrap:wrap}.row>div{min-width:0;overflow-wrap:anywhere}
label{display:block;margin-bottom:12px}input:not([type=radio]){display:block;width:100%;margin-top:4px;padding:10px;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--dim);border-radius:6px}
button{font:inherit;font-weight:600;padding:10px 16px;border:1px solid var(--go);border-radius:6px;background:var(--go);color:var(--on);cursor:pointer}
button.plain{background:none;color:var(--ink);border-color:var(--dim)}button.bad{background:none;color:var(--bad);border-color:var(--bad)}
:focus-visible{outline:3px solid var(--go);outline-offset:2px}a{color:var(--go)}code{overflow-wrap:anywhere;font-size:15px}
.err{color:var(--bad);font-weight:600}.ok{color:var(--go);font-weight:600}table{width:100%;border-collapse:collapse}td{padding:6px 8px 6px 0;border-top:1px solid var(--line);vertical-align:top}tr:first-child td{border-top:0}.card>:last-child{margin-bottom:0}`;

export const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} - CodeBridge</title><style>${STYLE}</style></head>
<body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;

export const form = (action: string, csrf: string, inner: string) =>
  `<form method="post" action="${esc(action)}"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;
export const hidden = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
export const error = (m?: string) => m ? `<p class="err" role="alert">${esc(m)}</p>` : '';
