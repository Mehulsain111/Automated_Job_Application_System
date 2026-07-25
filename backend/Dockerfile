# Use official Puppeteer image
FROM ghcr.io/puppeteer/puppeteer:latest

# Skip downloading Chrome again, use the one already in the image
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome-stable

WORKDIR /usr/src/app

# Copy package files and give permission to pptruser
COPY --chown=pptruser:pptruser package*.json ./

# Install npm dependencies
RUN npm install

# Copy all other backend files and give permission
COPY --chown=pptruser:pptruser . .

# Run the server (tumhari main file src/server.js hai)
CMD ["node", "src/server.js"]