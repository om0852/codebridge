# AI-to-computer bridge: market and problem research
22 December 2026

**How it was read.** GitHub, Claude's docs and Product Hunt were opened directly. Everything else, including Hacker News,
was read through search extracts because this session's network blocks those sites. Hacker News comments are anecdotes.
Reddit could not be searched. Items marked (extract) should be checked on the original page before being quoted publicly.

## 1. Direct competitors
| Product | What it already does | Gap or weakness found |
|---|---|---|
| [SteerLatch](https://www.producthunt.com/posts/steerlatch) (launched 25 Nov 2026) | Hosted OAuth MCP; Mac/Windows/Linux; files, terminal, desktop; phone STOP; shared "Context Hub" | 76 points, few comments; not developer-specific |
| [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) (10.7k stars, MIT) | Files, terminal, hosted remote mode for ChatGPT and Claude | Remote mode dominates its most-discussed issues; says it is "not a sandbox" |
| [Bridge](https://github.com/Manimaran-tech/bridge) (135 stars, MIT) | Gemini/Claude/ChatGPT, undo, approvals, Docker | No OAuth mentioned; default tunnel URL changes on restart |
| [ai-mcp-bridge](https://github.com/Gorachand22/ai-mcp-bridge) (1 star, noncommercial license) | Antigravity/VS Code extension, OAuth, undo, project memory | User sets up the tunnel; do not reuse its code commercially |
| [Comms Bridge](https://github.com/emranB/comms-bridge) (2 stars, MIT) | ChatGPT to one folder, per-tool switches | ChatGPT only; 64 KiB files |

## 2. Problems to design around
1. **"Online" but not working.** Desktop Commander [#798](https://github.com/wonderwhy-er/DesktopCommanderMCP/issues/798) (open): dashboard online, calls fail. Suspected: clock skew, duplicate processes, status races.
   -> Online means a real round-trip succeeded; one connection owner per device; server time only.
2. **Login lost on restart.** [#661](https://github.com/wonderwhy-er/DesktopCommanderMCP/issues/661): rotated refresh token was not saved.
   -> Device key in the OS keychain; atomic writes; restart test in CI.
3. **Folder limits bypassed.** Desktop Commander says terminal commands ignore its folder limits. The official filesystem server had [prefix and symlink escapes](https://cymulate.com/blog/cve-2025-53109-53110-escaperoute-anthropic/) (extract).
   -> Resolve real paths; run commands in an OS sandbox; no command blocklist as a boundary.
4. **Approval fatigue.** Users reportedly approve [about 93%](https://www.theregister.com/a/5284236) of prompts (extract).
   -> Auto-allow reversible work, prompt only for irreversible work, show the effect rather than the raw command.
5. **Mass deletion.** A user reported [48,000 files deleted](https://cybersecuritynews.com/claude-code-agent-file-deletion/) through nested Windows junctions (extract, unverified).
   -> Snapshot before each task, trash instead of delete, bulk-change limit, never follow junctions.
6. **Prompt injection and data theft.** [ChatGPT custom MCP exfiltration](https://promptarmor.substack.com/p/chatgpt-custom-mcp-data-exfiltration), [GitHub MCP](https://news.ycombinator.com/item?id=44097390) (extracts).
   -> Block secrets, redact output, no network for commands by default.
7. **Central relay is a target.** [Smithery flaw](https://blog.gitguardian.com/breaking-mcp-server-hosting/) exposed a token covering 3,000+ apps; [40,000+ exposed OpenClaw instances](https://www.infosecurity-magazine.com/news/researchers-40000-exposed-openclaw) (extracts).
   -> PC opens outbound connection only; policy enforced on the PC; no file contents stored; short-lived tokens.
8. **Context waste.** Tool definitions can take [40-50% of context](https://thenewstack.io/how-to-reduce-mcp-token-bloat/) (extract).
   -> About 10-12 tools, paged results, extra tools on demand.
9. **Failed edits.** A preprint reports [99% first-try acceptance for line-range edits vs 58% for search/replace](https://www.preprints.org/manuscript/202610.1889) on large refactors with one model (extract).
   -> Line-range edits plus a version check that rejects stale edits.
10. **False alarms and vague denials.** Desktop Commander #731, #795, #873.
    -> Every denial says which rule fired and how to change it.
11. **Trust.** Users called injected feedback prompts ["spyware"](https://github.com/wonderwhy-er/DesktopCommanderMCP/issues/180).
    -> Telemetry off by default; never put messages in the AI's context.
12. **Computer control is slow and falsely reports success.** [HN](https://news.ycombinator.com/item?id=41944637), [HN](https://news.ycombinator.com/item?id=45507936) (extracts, older models).
    -> Accessibility tree first, screenshots second; verify the result after each action.

## 3. Platform limits
| Platform | Finding |
|---|---|
| Gemini | [Official help](https://support.google.com/gemini/answer/17209137) (extract): 18+, US, personal account. A user in Indonesia reported access. English only per help extract. |
| ChatGPT | [Official help](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt) (extract): full MCP for Business and Enterprise/Edu. Third-party guides disagree about Plus/Pro. Test on real accounts. |
| Claude | [Docs](https://claude.com/docs/connectors/building): ~150,000 characters per result, 240 s per call, images supported, OAuth with dynamic registration. |
| Claude directory | [Checklist](https://claude.com/docs/connectors/building/review-criteria.md): separate read and write tools, annotate all tools. Lists no ban on computer control, but policy bars circumventing sandboxes; ask before relying on a listing. |
| MCP | [2026-07-28 revision](https://blog.modelcontextprotocol.io/posts/2026-07-28/) drops sessions (extract). Support both old and new clients. |

## 4. Business
- Pricing evidence is weak: mostly vendor blogs and anecdotes ($9-$49/month individual tiers).
- SteerLatch's founder mentions a three-month free offer; Desktop Commander is free. "Access to files" alone is hard to charge for.
- Repeated HN complaint: re-explaining projects when switching AI tools ([1](https://news.ycombinator.com/item?id=44798987), [2](https://news.ycombinator.com/item?id=44202592)). Many small tools already target it.

## 5. Other sources consulted (search extracts)
- Hacker News: [44219755](https://news.ycombinator.com/item?id=44219755), [47428217](https://news.ycombinator.com/item?id=47428217), [43856656](https://news.ycombinator.com/item?id=43856656), [49779329](https://news.ycombinator.com/item?id=49779329), [49488074](https://news.ycombinator.com/item?id=49488074), [50700649](https://news.ycombinator.com/item?id=50700649), [50895017](https://news.ycombinator.com/item?id=50895017), [47148454](https://news.ycombinator.com/item?id=47148454), [47645915](https://news.ycombinator.com/item?id=47645915), [49565799](https://news.ycombinator.com/item?id=49565799)
- Security: [JFrog](https://jfrog.com/blog/2025-6514-critical-mcp-remote-rce-vulnerability/), [Docker](https://www.docker.com/blog/mcp-horror-stories-the-supply-chain-attack/), [SC World](https://scworld.com/news/smithery-ai-fixes-path-traversal-flaw-that-exposed-3000-mcp-servers), [UpGuard](https://www.upguard.com/blog/mcp-security-incidents.md), [CData](https://www.cdata.com/blog/mcp-gateway-security-lessons), [Wiz](https://www.wiz.io/vulnerability-database/cve/cve-2025-53109), [NVD](https://nvd.nist.gov/vuln/detail/CVE-2025-53109), [Tenable](https://www.tenable.com/cve/CVE-2025-53109), [Kaspersky](https://www.kaspersky.com/blog/openclaw-vulnerabilities-exposed/55263/), [DigitalOcean](https://www.digitalocean.com/resources/articles/openclaw-security-challenges), [Firecrawl](https://www.firecrawl.dev/blog/secure-openclaw), [SiliconANGLE](https://siliconangle.com/2026/02/09/tens-thousands-openclaw-systems-exposed-due-misconfiguration-known-exploits/)
- Agent failures and approvals: [arXiv filesystem paper](https://arxiv.org/html/2604.13536), [arXiv approvals paper](https://arxiv.org/pdf/2605.24309), [TechRadar](https://techradar.com/pro/security/i-broke-something-a-claude-code-ai-agent-deleted-48-000-files-in-just-over-100-seconds-then-apologized-for-doing-so), [Fast Company](https://fastcompany.com/91533544/ai-coding-agent-deletes-pocketos-database), [Incident Database](https://incidentdatabase.ai/cite/1719/), [DeepWiki](https://deepwiki.com/vectara/awesome-agent-failures/3.6-database-and-code-deletion-incidents)
- Context and protocol: [Anthropic](https://www.anthropic.com/research/code-execution-with-mcp), [Atlassian](https://www.atlassian.com/blog/developer/mcp-compression-preventing-tool-bloat-in-ai-agents), [WorkOS](https://workos.com/blog/mcp-server-token-cost), [Red Hat](https://next.redhat.com/2026/04/23/how-sandboxed-python-reduces-tool-schema-overhead-in-ai-agents/), [CNCF](https://www.cncf.io/blog/2025/10/31/tool-descriptions-are-eating-up-all-your-ai-tokens-but-they-dont-have-to/), [AAIF](https://aaif.io/blog/migrate-sessions-to-stateless-requests-with-mcp-2026-07-28), [Better Stack](https://betterstack.com/community/guides/ai/mcp-stateless/), [Google Developers Blog](https://developers.googleblog.com/scaling-ai-agent-infrastructure-with-the-mcp-stateless-updates/)
- Editing: [Aider](https://aider.chat/docs/more/edit-formats.html), [Morph (vendor)](https://morphllm.com/edit-formats), [arXiv 2510.12487](https://arxiv.org/html/2510.12487v1), [Glama](https://glama.ai/mcp/servers/peteretelej/largefile)
- Computer control: [Microsoft Hybrid Computer Use](https://microsoft.github.io/Hybrid-Computer-Use/llms.txt), [Pinggy](https://pinggy.io/blog/best_computer_use_mcp_servers/)
- Competitor details: [ChatForest](https://chatforest.com/reviews/desktop-commander-mcp-server/), [AI Tools Atlas](https://aitoolsatlas.ai/tools/desktop-commander-mcp/pricing), [SteerLatch](https://www.steerlatch.com/en/), [Microsoft Store](https://apps.microsoft.com/detail/9pkgj3kgs0pd?hl=en-US&gl=LK)
- Client setup: [stas.run](https://stas.run/en/guides/gemini-custom-mcp-connector), [Google Developers](https://developers.google.com/connected-apps/mcp/dev-mode/usage), [OpenAI docs](https://developers.openai.com/api/docs/guides/developer-mode), [OpenAI forum](https://community.openai.com/t/write-actions-blocked-on-custom-mcp-server-business-plan-workspace-developer-mode-unavailable-at-workspace-level/1384381), [top-mcps](https://top-mcps.com/guides/how-to-add-mcp-to-chatgpt)
- Pricing: [Zuplo](https://zuplo.com/blog/mcp-monetization-models), [Dodo Payments](https://dodopayments.com/blogs/mcp-server-pricing-models), [Moesif](https://www.moesif.com/blog/api-strategy/model-context-protocol/Monetizing-MCP-Model-Context-Protocol-Servers-With-Moesif/), [Bain](https://www.bain.com/insights/how-ai-is-changing-data-monetization-technology-report-2026/), [DEV](https://dev.to/whoffagents/pricing-an-mcp-server-in-2026-why-we-charge-19mo-when-the-market-average-is-0-nig)
