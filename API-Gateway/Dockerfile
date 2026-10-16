FROM node:20-bookworm-slim

WORKDIR /app

COPY API-Gateway/package*.json ./
RUN npm install

COPY API-Gateway/ ./
COPY docker/scripts /opt/docker-scripts

# Strip CR in case the repo was checked out with CRLF line endings (Windows)
RUN sed -i 's/\r$//' /opt/docker-scripts/*.sh && chmod +x /opt/docker-scripts/service-entrypoint.sh

EXPOSE 5000

CMD ["/opt/docker-scripts/service-entrypoint.sh"]
