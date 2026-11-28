# The image agents run in when runtime.agents.in_bay is true.
#   docker build -f docker/agents.Dockerfile -t taktfab/agents:local .
# It holds the agent CLIs and bun (for Taktfab's MCP gateway). It holds no
# credentials: sign in to each CLI and mount its folder through
# runtime.agents.mounts, for example "~/.codex:/root/.codex".
FROM oven/bun:1
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates nodejs npm \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code @openai/codex @google/gemini-cli \
      @zed-industries/codex-acp @agentclientprotocol/claude-agent-acp opencode-ai \
 && npm cache clean --force
# Commits inside the bay are made by Taktfab on the host, not by agents.
RUN git config --system user.name "Taktfab agent" && git config --system user.email agent@taktfab.local
