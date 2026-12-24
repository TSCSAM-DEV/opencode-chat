# opencode-chat relay as a container service.
#
# Vercel runs the relay as a serverless function. Render, Railway, Zeabur and
# Leapcell run a container instead, so the same relay is packaged as a small
# always-on Node service. The relay code itself is node-service-relay.js and it
# only needs Node 20 or newer; there are no dependencies to install.
FROM node:22-alpine

WORKDIR /app
COPY node-service-relay.js ./
COPY package.json ./

# These hosts inject PORT; the relay reads it and listens on 0.0.0.0.
ENV PORT=3000
EXPOSE 3000

# The relay keeps no state, so a read-only root and a non-root user are enough.
USER node

CMD ["node", "node-service-relay.js"]
