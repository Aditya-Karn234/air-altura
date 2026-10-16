FROM node:20-bookworm-slim

WORKDIR /app

COPY Notifications-Service/package*.json ./
RUN npm install

COPY Notifications-Service/ ./
COPY docker/scripts /opt/docker-scripts

# Strip CR in case the repo was checked out with CRLF line endings (Windows)
RUN sed -i 's/\r$//' /opt/docker-scripts/*.sh && chmod +x /opt/docker-scripts/service-entrypoint.sh

CMD ["/opt/docker-scripts/service-entrypoint.sh"]
