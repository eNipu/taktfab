# The image agents run in when runtime.agents.in_bay is true.
#   docker build -f docker/agents.Dockerfile -t taktfab/agents:local .
# It holds the agent CLIs and bun (for Taktfab's MCP gateway). It holds no
# credentials: sign in to each CLI and mount its folder through
# runtime.agents.mounts, for example "~/.codex:/root/.codex".
# Node 22: Claude Code and claude-agent-acp need it, and Debian's own nodejs is older.
FROM node:22-bookworm-slim
COPY --from=oven/bun:1 /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code @openai/codex @google/gemini-cli \
      @agentclientprotocol/codex-acp @agentclientprotocol/claude-agent-acp opencode-ai \
 && npm cache clean --force
# Commits inside the bay are made by Taktfab on the host, not by agents.
RUN git config --system user.name "Taktfab agent" && git config --system user.email agent@taktfab.local
