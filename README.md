# CodeBridge (working name)

Lets AI chats (Gemini, Claude, ChatGPT) and IDEs work on a real project on your computer, with undo for every file change.

    AI chat  --MCP + login-->  CodeBridge server  <--connection opened by your PC--  codebridge start  -->  project folder
    IDE on the same PC  ------------------------------------------------------>  codebridge mcp    -->  project folder

## Try it on one computer
Needs Node.js 22.13+ and git.

    npm install && npm run build && npm link
    npm run relay                                   # terminal 1: server on http://localhost:8787
    node dist/src/relay/main.js invite              # terminal 2: prints an invite code for /signup
    codebridge add /path/to/project
    codebridge pair http://localhost:8787
    codebridge start

Web chats need a public https address, so they cannot reach a localhost server.

## IDE (no server needed)
Add this to the IDE's MCP settings. Antigravity, Cursor and others use this shape:

    { "mcpServers": { "codebridge": { "command": "codebridge", "args": ["mcp", "--client", "Antigravity"] } } }

If the IDE cannot find the command (common on Windows), use `"command": "node"` and put the full path of `dist/src/agent/cli.js` first in `args`.

## Checks (tests, builds)
AI can run only the commands you name, without internet, with the project read-only and secrets hidden.

    codebridge check shop test -- npm test
    codebridge check shop build --writable dist -- npm run build
    codebridge check shop test --image node:22 -- npm test      # Windows and macOS, uses Docker

Linux and WSL use bubblewrap (`sudo apt install bubblewrap`). Without a sandbox, checks are refused; there is no unsafe fallback.
Pull Docker images yourself first. Packages built for Windows or macOS may not work in a Linux image.

## Undo
    codebridge changes shop
    codebridge undo shop --last 5

Copies are kept for 30 days in `~/.codebridge`, outside the project. Undo refuses to overwrite newer work.
Files written by a check into a `--writable` folder are not covered by undo.

## Memory
AI apps share what they learn about a project, so you do not have to explain it again when you switch apps.

    codebridge memory shop                                  # what is remembered, and the latest changes
    codebridge memory shop add "Never edit payments/"       # a rule; or add --kind decision, --kind fact
    codebridge memory shop edit m1a2b3 "New text"
    codebridge memory shop remove m1a2b3
    codebridge memory shop undo c12ab34cd
    codebridge memory shop clear --yes                      # deletes everything, including the history

AI apps can add decisions and facts by themselves; only you can set rules. Memory stays on this computer, outside the project.
Do not save secrets in it. A removed item stays in the history until you clear the memory.

## Put the server online
    docker build -t codebridge-server .
    docker run -d --restart unless-stopped -p 127.0.0.1:8787:8787 -v codebridge:/data \
      -e PUBLIC_URL=https://bridge.example.com -e TRUST_PROXY=1 --name codebridge codebridge-server
    docker exec codebridge node dist/src/relay/main.js invite

Put an https proxy such as Caddy in front (`bridge.example.com { reverse_proxy 127.0.0.1:8787 }`). It must pass WebSockets
and add the visitor's address as the last `X-Forwarded-For` entry. Run one copy only: connections are held in memory.
Accounts are kept in the `/data` volume, or in MongoDB when `DATABASE_URL` is set. MongoDB must be a replica set, as on Atlas; a plain single server is refused.
Then add `https://bridge.example.com/mcp` as a custom MCP server in the AI app.

### Render (free)
1. Create a free MongoDB cluster at mongodb.com/atlas and a database user, and copy the `mongodb+srv://` connection string with that password in it.
   Under Network Access, allow the outbound IP ranges that Render shows under Connect > Outbound. Allowing `0.0.0.0/0` also works, but then only the password protects the database.
2. Put this folder in a private GitHub repository.
3. In Render choose New > Blueprint, pick the repository and paste the connection string as `DATABASE_URL`.

`render.yaml` sets the rest. The public address comes from Render by itself; set `PUBLIC_URL` only for your own domain.
The first invite code is printed in the logs. `KEEP_AWAKE=1` makes the server call itself every minute so it does not sleep.
One service awake all month uses about 744 of Render's 750 free hours, so run nothing else in that workspace.

More invites, from your own computer: allow your own address under Network Access in Atlas, set `DATABASE_URL` to the same string and run `node dist/src/relay/main.js invite`.

## What protects the user
- Limits are enforced on the PC, so the server cannot widen them. Settings live outside every project.
- Files outside the project, common secret files and `.git` are blocked. Common key formats are hidden in output.
- Editor and tool folders such as `.vscode` can be read but not changed, because they may run by themselves.
- The server stores no file names, file contents, project memory or tool arguments. They do pass through it in readable form.

## Known limits
- AI can still write bad or harmful code into normal project files. Review changes before running them outside a check.
- Secret detection works by file name and known key formats. A password in an ordinary file is not detected.
- The PC's key is in a private file, not yet in the system keychain.
- No password reset, email verification, billing or automatic start at login yet.
- On Windows only the install and sharing a folder have been tried; macOS is untested, as are the live Gemini, Claude and ChatGPT sites.
- Get an outside security review before opening this to the public.

`npm test` runs all tests with SQLite. To run them with MongoDB too, start a throwaway one and set `TEST_DATABASE_URL`:

    docker run -d --rm --name codebridge-mongo -p 127.0.0.1:27018:27018 mongo:8 --replSet rs0 --port 27018
    docker exec codebridge-mongo mongosh --quiet --port 27018 --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27018'}]})"
    TEST_DATABASE_URL='mongodb://127.0.0.1:27018/?replicaSet=rs0' npm test

The tests use and delete the databases `codebridge_test_db` and `codebridge_test_e2e` there. `RESEARCH.md` holds the market research.
