# AdTest.AI MCP server — stdio transport. Built by the Docker MCP registry
# (mcp/adtest) and runnable directly:
#   docker build -t adtest-mcp . && docker run -i -e ADTEST_API_KEY=adk_... adtest-mcp
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY index.js ./
USER node
ENTRYPOINT ["node", "/app/index.js"]
