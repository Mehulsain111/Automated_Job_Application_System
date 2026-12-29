# Use official Puppeteer image
FROM ghcr.io/puppeteer/puppeteer:latest

# Skip downloading Chrome again, use the one already in the image
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable

WORKDIR /usr/src/app

# Copy package files and give permission to pptruser
COPY --chown=pptruser:pptruser package*.json ./

# Install npm dependencies
RUN npm ci --omit=dev --ignore-scripts

# Copy all other backend files and give permission
COPY --chown=pptruser:pptruser . .

ENV NODE_ENV=production PORT=4000
EXPOSE 4000
USER pptruser
CMD ["node", "src/server.js"]